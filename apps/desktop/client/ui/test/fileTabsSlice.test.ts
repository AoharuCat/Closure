import { describe, it, expect, beforeEach, vi } from 'vitest';
import { create } from 'zustand';
import { registerEditorContentFlush } from '../src/shared/store/editorContentFlush';
import { createFileTabsSlice, type FileTabsSlice } from '../src/shared/store/fileTabsSlice';
import { loadProjectSession, persistProjectSession } from '../src/shared/store/workspaceSession';

declare global {
  interface Window {
    closureDesktop: any;
  }
}

const useTestStore = create<FileTabsSlice>()((...a) => createFileTabsSlice(...a));

type SessionTestState = FileTabsSlice & {
  currentProject: { name: string; path: string; type: 'novel' } | null;
  mainView?: 'files' | 'page';
};

const useSessionStore = create<SessionTestState>()((...a) => ({
  currentProject: { name: 'Session Project', path: '/p', type: 'novel' },
  mainView: 'page',
  ...createFileTabsSlice(...(a as any)),
}));

function reset() {
  useTestStore.setState({
    openFiles: [],
    activeFilePath: null,
    recentlyClosed: [],
    pinnedPaths: new Set(),
  });
  useSessionStore.setState({
    currentProject: { name: 'Session Project', path: '/p', type: 'novel' },
    mainView: 'page',
    openFiles: [],
    activeFilePath: null,
    recentlyClosed: [],
    pinnedPaths: new Set(),
    pendingCloseConfirm: null,
    pendingBulkClose: null,
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('fileTabsSlice', () => {
  beforeEach(() => {
    localStorage.clear();
    reset();
    (globalThis.window as any) = globalThis.window ?? {};
    (window as any).closureDesktop = {
      fs: {
        writeFile: vi.fn(async () => true),
        readFile: vi.fn(async (path: string) => `loaded:${path}`),
        docxToHtml: vi.fn(async (path: string) => `<p>preview:${path}</p>`),
      },
    };
  });

  it('opens a file as new tab', () => {
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'hello');
    const s = useTestStore.getState();
    expect(s.openFiles).toHaveLength(1);
    expect(s.openFiles[0].content).toBe('hello');
    expect(s.openFiles[0].savedContent).toBe('hello');
    expect(s.activeFilePath).toBe('/p/a.md');
  });

  it('activates existing tab when opened again', () => {
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'hello');
    useTestStore.getState().openFile('/p/b.md', 'b.md', 'world');
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'IGNORED');
    const s = useTestStore.getState();
    expect(s.openFiles).toHaveLength(2);
    expect(s.activeFilePath).toBe('/p/a.md');
    expect(s.openFiles[0].content).toBe('hello'); // not overwritten
  });

  // W11a（design §16.2）：页内列表打开文档——放进 openFiles（照常进会话快照）但不切视图、
  // 不换激活标签；缺省（activate 省略）行为不变。
  it('activate:false adds the tab without touching mainView / activeFilePath, and still persists', () => {
    useSessionStore.getState().openFile('/p/a.md', 'a.md', 'hello');
    useSessionStore.setState({ mainView: 'page' });
    useSessionStore.getState().openFile('/p/chapters/1.md', '1.md', 'body', { activate: false });
    let s = useSessionStore.getState();
    expect(s.openFiles.map((f) => f.path)).toEqual(['/p/a.md', '/p/chapters/1.md']);
    expect(s.activeFilePath).toBe('/p/a.md');
    expect(s.mainView).toBe('page');
    expect(loadProjectSession('/p')?.openFiles.map((f) => f.path)).toEqual([
      '/p/a.md',
      '/p/chapters/1.md',
    ]);

    // 已开标签再以 activate:false 打开：不切视图、不换激活、不覆盖内容，并移出最近关闭栈。
    useSessionStore.setState({
      recentlyClosed: [{ path: '/p/chapters/1.md', name: '1.md', kind: 'text' }],
    });
    useSessionStore.getState().openFile('/p/chapters/1.md', '1.md', 'IGNORED', { activate: false });
    s = useSessionStore.getState();
    expect(s.openFiles).toHaveLength(2);
    expect(s.openFiles[1].content).toBe('body');
    expect(s.activeFilePath).toBe('/p/a.md');
    expect(s.mainView).toBe('page');
    expect(s.recentlyClosed).toEqual([]);

    // 缺省（activate 省略）= 既有行为：激活并切文件视图。
    useSessionStore.getState().openFile('/p/chapters/1.md', '1.md', 'IGNORED');
    s = useSessionStore.getState();
    expect(s.activeFilePath).toBe('/p/chapters/1.md');
    expect(s.mainView).toBe('files');
  });

  // ── C1.2 CR-004：openFile 带 reveal（一次性定位请求——lint issue 点击跳转编辑器行列）──

  it('openFile 带 reveal：新 tab 携带定位请求；重开已存在 tab 更新 reveal 且不覆盖内容', () => {
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'hello', {
      reveal: { line: 3, column: 5, text: '填充词' },
    });
    expect(useTestStore.getState().openFiles[0]!.reveal).toEqual({
      line: 3,
      column: 5,
      text: '填充词',
    });

    // 重开（tab 已存在）——reveal 更新（重复点击同一 issue 再定位），content 不覆盖。
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'IGNORED', { reveal: { line: 9 } });
    const s = useTestStore.getState();
    expect(s.openFiles[0]!.reveal).toEqual({ line: 9 });
    expect(s.openFiles[0]!.content).toBe('hello');

    // 不带 reveal 的重开（如 tab 栏点击）不清既有 reveal——只有编辑器消费才清。
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'IGNORED');
    expect(useTestStore.getState().openFiles[0]!.reveal).toEqual({ line: 9 });
  });

  it('clearFileReveal 清除 pending reveal（编辑器消费后）；无 reveal 时无操作', () => {
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'hello', { reveal: { line: 3 } });
    useTestStore.getState().openFile('/p/b.md', 'b.md', 'world');
    useTestStore.getState().clearFileReveal('/p/a.md');
    expect(useTestStore.getState().openFiles[0]!.reveal).toBeUndefined();
    // 无 reveal / 不存在的路径 → 无操作不炸。
    useTestStore.getState().clearFileReveal('/p/b.md');
    useTestStore.getState().clearFileReveal('/p/none.md');
    expect(useTestStore.getState().openFiles[1]!.content).toBe('world');
  });

  it('saveFile writes to disk and clears dirty', async () => {
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'hello');
    useTestStore.getState().updateFileContent('/p/a.md', 'hello edited');
    const ok = await useTestStore.getState().saveFile('/p/a.md');
    expect(ok).toBe(true);
    expect(window.closureDesktop.fs.writeFile).toHaveBeenCalledWith(
      '/p/a.md',
      'hello edited',
      'hello',
    );
    const s = useTestStore.getState();
    expect(s.openFiles[0].savedContent).toBe('hello edited');
  });

  it('saveFile keeps dirty on failure', async () => {
    (window as any).closureDesktop.fs.writeFile = vi.fn(async () => false);
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'hello');
    useTestStore.getState().updateFileContent('/p/a.md', 'hello edited');
    const ok = await useTestStore.getState().saveFile('/p/a.md');
    expect(ok).toBe(false);
    expect(useTestStore.getState().openFiles[0].savedContent).toBe('hello');
  });

  it('does not confirm a save when the desktop write capability is missing', async () => {
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'hello');
    useTestStore.getState().updateFileContent('/p/a.md', 'my edit');
    delete window.closureDesktop.fs.writeFile;
    expect(await useTestStore.getState().saveFile('/p/a.md')).toBe(false);
    expect(useTestStore.getState().openFiles[0].savedContent).toBe('hello');
    expect(useTestStore.getState().hasDirtyFiles()).toBe(true);
  });

  it('consumes Keep mine only after the accepted disk version is actually written', async () => {
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'hello');
    useTestStore.getState().updateFileContent('/p/a.md', 'my edit');
    useTestStore.getState().markExternalChange('/p/a.md', 'changed');
    useTestStore.getState().keepLocalVersion('/p/a.md');
    window.closureDesktop.fs.readFile.mockResolvedValue('external edit');
    window.closureDesktop.fs.writeFile.mockResolvedValueOnce(false).mockResolvedValue(true);
    expect(await useTestStore.getState().saveFile('/p/a.md')).toBe(false);
    expect(useTestStore.getState().openFiles[0].externalOverwriteId).toBeDefined();
    expect(await useTestStore.getState().saveFile('/p/a.md')).toBe(true);
    expect(window.closureDesktop.fs.writeFile).toHaveBeenLastCalledWith(
      '/p/a.md',
      'my edit',
      'external edit',
    );
    expect(useTestStore.getState().openFiles[0].externalOverwriteId).toBeUndefined();
    useTestStore.getState().updateFileContent('/p/a.md', 'next edit');
    expect(await useTestStore.getState().saveFile('/p/a.md')).toBe(true);
    expect(window.closureDesktop.fs.writeFile).toHaveBeenLastCalledWith(
      '/p/a.md',
      'next edit',
      'my edit',
    );
    expect(window.closureDesktop.fs.readFile).toHaveBeenCalledTimes(2);
  });

  it('requires the observed absence for an explicit Save anyway after external deletion', async () => {
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'hello');
    useTestStore.getState().updateFileContent('/p/a.md', 'restore this');
    useTestStore.getState().markExternalChange('/p/a.md', 'deleted');
    window.closureDesktop.fs.readFile.mockResolvedValue(null);
    expect(await useTestStore.getState().saveFile('/p/a.md', { acceptExternalChange: true })).toBe(
      true,
    );
    expect(window.closureDesktop.fs.writeFile).toHaveBeenCalledWith(
      '/p/a.md',
      'restore this',
      null,
    );
    useTestStore.getState().keepLocalVersion('/p/a.md', true);
    expect(useTestStore.getState().openFiles[0].externalState).toBeUndefined();
    expect(useTestStore.getState().openFiles[0].externalOverwriteId).toBeUndefined();
  });

  it('revokes a pending Keep mine acceptance when another external change arrives', async () => {
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'hello');
    useTestStore.getState().updateFileContent('/p/a.md', 'my edit');
    useTestStore.getState().keepLocalVersion('/p/a.md');
    useTestStore.getState().markExternalChange('/p/a.md', 'changed');
    expect(await useTestStore.getState().saveFile('/p/a.md')).toBe(true);
    expect(window.closureDesktop.fs.writeFile).toHaveBeenCalledWith('/p/a.md', 'my edit', 'hello');
    expect(window.closureDesktop.fs.readFile).not.toHaveBeenCalled();
  });

  it('saveFile only confirms the content snapshot that reached disk', async () => {
    const write = deferred<boolean>();
    (window as any).closureDesktop.fs.writeFile = vi.fn(() => write.promise);
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'hello');
    useTestStore.getState().updateFileContent('/p/a.md', 'snapshot A');

    const saving = useTestStore.getState().saveFile('/p/a.md');
    useTestStore.getState().updateFileContent('/p/a.md', 'snapshot B');
    write.resolve(true);

    expect(await saving).toBe(false);
    expect(window.closureDesktop.fs.writeFile).toHaveBeenCalledWith(
      '/p/a.md',
      'snapshot A',
      'hello',
    );
    expect(useTestStore.getState().openFiles[0]).toMatchObject({
      content: 'snapshot B',
      savedContent: 'snapshot A',
    });
    expect(useTestStore.getState().hasDirtyFiles()).toBe(true);
  });

  it('saveAllOpenFiles only saves dirty tabs', async () => {
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'hello');
    useTestStore.getState().openFile('/p/b.md', 'b.md', 'world');
    useTestStore.getState().updateFileContent('/p/a.md', 'edited');
    await useTestStore.getState().saveAllOpenFiles();
    expect(window.closureDesktop.fs.writeFile).toHaveBeenCalledTimes(1);
    expect(window.closureDesktop.fs.writeFile).toHaveBeenCalledWith('/p/a.md', 'edited', 'hello');
  });

  it('saveFile flushes pending editor content before writing', async () => {
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'hello');
    const unregister = registerEditorContentFlush(() => {
      useTestStore.getState().updateFileContent('/p/a.md', 'from-editor-buffer');
    });
    try {
      const ok = await useTestStore.getState().saveFile('/p/a.md');
      expect(ok).toBe(true);
      expect(window.closureDesktop.fs.writeFile).toHaveBeenCalledWith(
        '/p/a.md',
        'from-editor-buffer',
        'hello',
      );
      expect(useTestStore.getState().openFiles[0].savedContent).toBe('from-editor-buffer');
    } finally {
      unregister();
    }
  });

  it('hasDirtyFiles flushes pending editor content first', () => {
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'hello');
    expect(useTestStore.getState().hasDirtyFiles()).toBe(false);
    const unregister = registerEditorContentFlush(() => {
      useTestStore.getState().updateFileContent('/p/a.md', 'typed-but-not-flushed');
    });
    try {
      expect(useTestStore.getState().hasDirtyFiles()).toBe(true);
      expect(useTestStore.getState().openFiles[0].content).toBe('typed-but-not-flushed');
    } finally {
      unregister();
    }
  });

  it('saveAllOpenFiles reports every failed path', async () => {
    (window as any).closureDesktop.fs.writeFile = vi.fn(async (path: string) => path !== '/p/b.md');
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'a');
    useTestStore.getState().openFile('/p/b.md', 'b.md', 'b');
    useTestStore.getState().updateFileContent('/p/a.md', 'edited a');
    useTestStore.getState().updateFileContent('/p/b.md', 'edited b');

    await expect(useTestStore.getState().saveAllOpenFiles()).resolves.toEqual({
      failed: ['/p/b.md'],
    });
  });

  it('confirmBulkClose keeps tabs open when saving any file fails', async () => {
    (window as any).closureDesktop.fs.writeFile = vi.fn(async () => false);
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'a');
    useTestStore.getState().updateFileContent('/p/a.md', 'edited');
    useTestStore.getState().closeAllFiles();

    await useTestStore.getState().confirmBulkClose(true);

    expect(useTestStore.getState().openFiles.map((file) => file.path)).toEqual(['/p/a.md']);
    expect(useTestStore.getState().pendingBulkClose).not.toBeNull();
  });

  it('confirmBulkClose 保存期间标签被重置时不会关闭新项目标签', async () => {
    const write = deferred<boolean>();
    (window as any).closureDesktop.fs.writeFile = vi.fn(() => write.promise);
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'a');
    useTestStore.getState().updateFileContent('/p/a.md', 'edited');
    useTestStore.getState().closeAllFiles();

    const confirming = useTestStore.getState().confirmBulkClose(true);
    useTestStore.setState({
      openFiles: [],
      activeFilePath: null,
      pendingBulkClose: null,
      recentlyClosed: [],
      pinnedPaths: new Set(),
    });
    useTestStore.getState().openFile('/b/b.md', 'b.md', 'B');
    write.resolve(true);
    await confirming;

    expect(useTestStore.getState().openFiles.map((file) => file.path)).toEqual(['/b/b.md']);
    expect(useTestStore.getState().activeFilePath).toBe('/b/b.md');
    expect(useTestStore.getState().recentlyClosed).toEqual([]);
  });

  it('closeFile records into recentlyClosed', () => {
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'hello');
    useTestStore.getState().closeFile('/p/a.md');
    const s = useTestStore.getState();
    expect(s.openFiles).toHaveLength(0);
    expect(s.recentlyClosed).toHaveLength(1);
    expect(s.recentlyClosed[0].path).toBe('/p/a.md');
  });

  it('reopenLastClosedFile re-reads content from disk', async () => {
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'hello');
    useTestStore.getState().closeFile('/p/a.md');
    await useTestStore.getState().reopenLastClosedFile();
    const s = useTestStore.getState();
    expect(s.openFiles).toHaveLength(1);
    expect(s.openFiles[0].content).toBe('loaded:/p/a.md');
    expect(s.recentlyClosed).toHaveLength(0);
    expect(window.closureDesktop.fs.readFile).toHaveBeenCalledWith('/p/a.md');
  });

  it('image tabs are excluded from recentlyClosed', () => {
    useTestStore.getState().openFile('/p/img.png', 'img.png', '', {
      kind: 'image',
      dataUrl: 'data:image/png;base64,xxx',
    });
    useTestStore.getState().closeFile('/p/img.png');
    expect(useTestStore.getState().recentlyClosed).toHaveLength(0);
  });

  it('closeOtherFiles keeps only the anchor', () => {
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'a');
    useTestStore.getState().openFile('/p/b.md', 'b.md', 'b');
    useTestStore.getState().openFile('/p/c.md', 'c.md', 'c');
    useTestStore.getState().closeOtherFiles('/p/b.md');
    const s = useTestStore.getState();
    expect(s.openFiles).toHaveLength(1);
    expect(s.openFiles[0].path).toBe('/p/b.md');
    expect(s.activeFilePath).toBe('/p/b.md');
  });

  it('closeFilesToRight closes only tabs after anchor', () => {
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'a');
    useTestStore.getState().openFile('/p/b.md', 'b.md', 'b');
    useTestStore.getState().openFile('/p/c.md', 'c.md', 'c');
    useTestStore.getState().closeFilesToRight('/p/a.md');
    const s = useTestStore.getState();
    expect(s.openFiles.map((f) => f.path)).toEqual(['/p/a.md']);
  });

  it('closeAllFiles clears all', () => {
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'a');
    useTestStore.getState().openFile('/p/b.md', 'b.md', 'b');
    useTestStore.getState().closeAllFiles();
    expect(useTestStore.getState().openFiles).toHaveLength(0);
    expect(useTestStore.getState().recentlyClosed).toHaveLength(2);
  });

  it('renameOpenFile rebases a single renamed file and its display name', () => {
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'a');
    useTestStore.getState().renameOpenFile('/p/a.md', '/p/renamed.md', 'renamed.md');
    const s = useTestStore.getState();
    expect(s.openFiles[0].path).toBe('/p/renamed.md');
    expect(s.openFiles[0].name).toBe('renamed.md');
    expect(s.activeFilePath).toBe('/p/renamed.md');
  });

  it('renameOpenFile rebases files nested under a renamed directory', () => {
    useTestStore.getState().openFile('/p/chapters/c1.md', 'c1.md', '1');
    useTestStore.getState().openFile('/p/chapters/c2.md', 'c2.md', '2');
    useTestStore.getState().openFile('/p/other.md', 'other.md', 'o');
    // Rename the `chapters` directory.
    useTestStore.getState().renameOpenFile('/p/chapters', '/p/parts', 'parts');
    const paths = useTestStore.getState().openFiles.map((f) => f.path);
    expect(paths).toEqual(['/p/parts/c1.md', '/p/parts/c2.md', '/p/other.md']);
    // Nested files keep their own display name; only the prefix changed.
    expect(useTestStore.getState().openFiles[0].name).toBe('c1.md');
  });

  it('closeFilesUnder force-closes a deleted file and its nested tabs', () => {
    useTestStore.getState().openFile('/p/chapters/c1.md', 'c1.md', '1');
    useTestStore.getState().openFile('/p/chapters/c2.md', 'c2.md', '2');
    useTestStore.getState().openFile('/p/keep.md', 'keep.md', 'k');
    // Even with a dirty buffer, a deleted dir's tabs must close without prompting.
    useTestStore.getState().updateFileContent('/p/chapters/c1.md', 'edited');
    useTestStore.getState().closeFilesUnder('/p/chapters');
    expect(useTestStore.getState().openFiles.map((f) => f.path)).toEqual(['/p/keep.md']);
  });

  it('reloadFile clears an external-change flag and resyncs content', async () => {
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'hello');
    useTestStore.getState().markExternalChange('/p/a.md', 'changed');
    expect(useTestStore.getState().openFiles[0].externalState).toBe('changed');
    await useTestStore.getState().reloadFile('/p/a.md');
    const tab = useTestStore.getState().openFiles[0];
    expect(tab.externalState).toBeUndefined();
    expect(tab.content).toBe('loaded:/p/a.md');
    expect(tab.savedContent).toBe('loaded:/p/a.md');
  });

  it('keepLocalVersion dismisses the banner but preserves unsaved edits', () => {
    useTestStore.getState().openFile('/p/a.md', 'a.md', 'hello');
    useTestStore.getState().updateFileContent('/p/a.md', 'my edit');
    useTestStore.getState().markExternalChange('/p/a.md', 'changed');
    useTestStore.getState().keepLocalVersion('/p/a.md');
    const tab = useTestStore.getState().openFiles[0];
    expect(tab.externalState).toBeUndefined();
    expect(tab.content).toBe('my edit'); // unsaved edit kept
    expect(tab.savedContent).toBe('hello');
  });

  it('persists per-project open tabs without storing manuscript content', () => {
    useSessionStore.getState().openFile('/p/a.md', 'a.md', 'hello manuscript');
    useSessionStore.getState().openFile('/p/b.md', 'b.md', 'second manuscript');
    useSessionStore.getState().togglePinTab('/p/b.md');
    useSessionStore.getState().updateFileViewport('/p/a.md', {
      selectionStart: 2,
      selectionEnd: 5,
      scrollTop: 120,
    });

    const snapshot = loadProjectSession('/p');
    expect(snapshot?.activeFilePath).toBe('/p/b.md');
    expect(snapshot?.pinnedPaths).toEqual(['/p/b.md']);
    expect(snapshot?.openFiles).toEqual([
      expect.objectContaining({
        path: '/p/b.md',
        name: 'b.md',
        kind: 'text',
      }),
      expect.objectContaining({
        path: '/p/a.md',
        name: 'a.md',
        kind: 'text',
        selectionStart: 2,
        selectionEnd: 5,
        scrollTop: 120,
      }),
    ]);
    expect(JSON.stringify(snapshot)).not.toContain('manuscript');
  });

  it('restores project tabs by eagerly reading only the active file and lazy-loading inactive tabs on activation', async () => {
    persistProjectSession('/p', {
      version: 1,
      activeFilePath: '/p/b.md',
      pinnedPaths: ['/p/b.md'],
      openFiles: [
        {
          path: '/p/a.md',
          name: 'a.md',
          kind: 'text',
          selectionStart: 1,
          selectionEnd: 3,
          scrollTop: 44,
        },
        { path: '/p/b.md', name: 'b.md', kind: 'text' },
      ],
    });

    await useSessionStore.getState().restoreProjectTabs('/p');

    const s = useSessionStore.getState();
    expect(window.closureDesktop.fs.readFile).not.toHaveBeenCalledWith('/p/a.md');
    expect(window.closureDesktop.fs.readFile).toHaveBeenCalledWith('/p/b.md');
    expect(
      s.openFiles.map((f) => ({ path: f.path, content: f.content, unloaded: f.unloaded })),
    ).toEqual([
      { path: '/p/a.md', content: '', unloaded: true },
      { path: '/p/b.md', content: 'loaded:/p/b.md', unloaded: undefined },
    ]);
    expect(s.activeFilePath).toBe('/p/b.md');
    expect(s.pinnedPaths.has('/p/b.md')).toBe(true);
    expect(s.openFiles[0].selectionStart).toBe(1);
    expect(s.openFiles[0].selectionEnd).toBe(3);
    expect(s.openFiles[0].scrollTop).toBe(44);
    expect(s.mainView).toBe('files');

    // Activating the lazy tab loads its content on demand
    useSessionStore.getState().cycleActiveFile(-1);
    await Promise.resolve();
    await Promise.resolve();
    const afterActivate = useSessionStore.getState();
    expect(window.closureDesktop.fs.readFile).toHaveBeenCalledWith('/p/a.md');
    expect(afterActivate.openFiles[0]).toMatchObject({
      path: '/p/a.md',
      content: 'loaded:/p/a.md',
      unloaded: undefined,
    });
  });

  // W11a：只有页内打开的文件（无激活标签）→ 快照记 null，恢复时留在页面视图。
  it('in-page-only tabs persist activeFilePath null and restore without leaving the page view', async () => {
    useSessionStore.setState({ mainView: 'page' });
    useSessionStore.getState().openFile('/p/chapters/1.md', '1.md', 'body', { activate: false });
    expect(loadProjectSession('/p')?.activeFilePath).toBeNull();

    useSessionStore.setState({ openFiles: [], activeFilePath: null, mainView: 'page' });
    await useSessionStore.getState().restoreProjectTabs('/p');
    const s = useSessionStore.getState();
    expect(s.openFiles.map((f) => f.path)).toEqual(['/p/chapters/1.md']);
    expect(s.activeFilePath).toBe('/p/chapters/1.md');
    expect(s.mainView).toBe('page');
  });

  it('does not publish restored tabs after the active project changes', async () => {
    persistProjectSession('/p', {
      version: 1,
      activeFilePath: '/p/a.md',
      pinnedPaths: [],
      openFiles: [{ path: '/p/a.md', name: 'a.md', kind: 'text' }],
    });
    const read = deferred<string>();
    (window as any).closureDesktop.fs.readFile = vi.fn(() => read.promise);

    const restoring = useSessionStore.getState().restoreProjectTabs('/p');
    useSessionStore.setState({
      currentProject: { name: 'Project B', path: '/b', type: 'novel' },
      openFiles: [],
      activeFilePath: null,
      pinnedPaths: new Set(),
    });
    useSessionStore.getState().openFile('/b/b.md', 'b.md', 'B');
    read.resolve('A');
    await restoring;

    expect(useSessionStore.getState().openFiles.map((file) => file.path)).toEqual(['/b/b.md']);
    expect(useSessionStore.getState().activeFilePath).toBe('/b/b.md');
  });

  it('restores docx tabs by converting them back to preview HTML', async () => {
    persistProjectSession('/p', {
      version: 1,
      activeFilePath: '/p/source.docx',
      pinnedPaths: [],
      openFiles: [{ path: '/p/source.docx', name: 'source.docx', kind: 'docx' }],
    });

    await useSessionStore.getState().restoreProjectTabs('/p');

    const tab = useSessionStore.getState().openFiles[0];
    expect(window.closureDesktop.fs.docxToHtml).toHaveBeenCalledWith('/p/source.docx');
    expect(tab).toMatchObject({
      path: '/p/source.docx',
      name: 'source.docx',
      kind: 'docx',
      content: '<p>preview:/p/source.docx</p>',
      savedContent: '<p>preview:/p/source.docx</p>',
    });
  });

  it('does not persist viewport again when values are unchanged', () => {
    useSessionStore.getState().openFile('/p/a.md', 'a.md', 'hello');
    useSessionStore.getState().updateFileViewport('/p/a.md', {
      selectionStart: 2,
      selectionEnd: 2,
      scrollTop: 20,
    });
    const before = loadProjectSession('/p');
    const beforeOpenFiles = useSessionStore.getState().openFiles;
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

    useSessionStore.getState().updateFileViewport('/p/a.md', {
      selectionStart: 2,
      selectionEnd: 2,
      scrollTop: 20,
    });

    expect(useSessionStore.getState().openFiles).toBe(beforeOpenFiles);
    expect(setItemSpy).not.toHaveBeenCalled();
    expect(loadProjectSession('/p')).toEqual(before);
  });
});
