import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TextFileEditor } from '../src/features/editor/TextFileEditor';
import { MarkdownEditor } from '../src/features/editor/file-editor/MarkdownEditor';
import { CodeEditor } from '../src/features/editor/file-editor/CodeEditor';
import { useAppStore } from '../src/shared/store/appStore';
import { loadProjectSession } from '../src/shared/store/workspaceSession';
import type { FileTab } from '../src/shared/store/fileTabsSlice';

const FM_A = '---\norder: 1\ntitle: A\n---\n';
const M_A = '<!-- mat-chapter index=0 title="甲章" method=regex confidence=high -->';
const CONTENT_A = `${FM_A}甲文件独有正文\n\n${M_A}\n甲章锚行`;

const FM_B = '---\norder: 2\ntitle: B\n---\n';
const M_B = '<!-- mat-chapter index=0 title="乙章" method=regex confidence=high -->';
const CONTENT_B = `${FM_B}乙文件独有正文\n\n${M_B}\n乙章锚行`;

const PATH_A = '/proj/chapters/a.md';
const PATH_B = '/proj/chapters/b.md';
const PATH_YAML = '/proj/config.yaml';

function makeTab(id: string, path: string, content: string, extra?: Partial<FileTab>): FileTab {
  return {
    id,
    path,
    name: path.split('/').pop() ?? path,
    content,
    savedContent: content,
    kind: 'text',
    ...extra,
  };
}

function ActiveTextEditorHarness() {
  const activeFilePath = useAppStore((s) => s.activeFilePath);
  const file = useAppStore((s) => s.openFiles.find((f) => f.path === activeFilePath));
  if (!file) return null;
  return <TextFileEditor file={file} hideOutline />;
}

function UnkeyedMarkdownHarness() {
  const activeFilePath = useAppStore((s) => s.activeFilePath);
  const file = useAppStore((s) => s.openFiles.find((f) => f.path === activeFilePath));
  if (!file) return null;
  // Intentionally omits `key={file.id}` to exercise MarkdownEditor defense-in-depth.
  return <MarkdownEditor file={file} hideOutline />;
}

function ActiveCodeEditorHarness() {
  const activeFilePath = useAppStore((s) => s.activeFilePath);
  const file = useAppStore((s) => s.openFiles.find((f) => f.path === activeFilePath));
  if (!file) return null;
  return <CodeEditor file={file} />;
}

describe('Round 16 (P1C12) — Editor cross-file isolation, tab flush-on-switch/close, CodeEditor IME/debounce & sandbox readOnly', () => {
  const origAppState = useAppStore.getState();

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    window.localStorage.clear();
    useAppStore.setState(origAppState, true);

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

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      fs: {
        readFile: vi.fn(async () => null),
        writeFile: vi.fn(async () => true),
      },
    };

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: { name: 'Round 16 Book', path: '/proj', type: 'novel' },
      openFiles: [],
      activeFilePath: null,
      recentlyClosed: [],
      pinnedPaths: new Set(),
      pendingCloseConfirm: null,
      pendingBulkClose: null,
      findRequest: null,
      spellCheck: false,
    } as never);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    useAppStore.setState(origAppState, true);
  });

  // ── P0 #1 + P2 #5: 200ms debounce window tab switch (Ctrl+Tab & direct unmount) ──

  it('[P0 #1 + P2 #5] Ctrl+Tab (cycleActiveFile) inside 200ms debounce window flushes A cleanly without overwriting B or mixing hidden markers/frontmatter', async () => {
    useAppStore.setState({
      openFiles: [makeTab('tab-a', PATH_A, CONTENT_A), makeTab('tab-b', PATH_B, CONTENT_B)],
      activeFilePath: PATH_A,
    } as never);

    const { container } = render(<ActiveTextEditorHarness />);
    await waitFor(() => {
      expect(container.querySelector('.tiptap')?.textContent).toContain('甲文件独有正文');
    });

    // Trigger a real ProseMirror transaction (p -> h1) without waiting for the 200ms debounce
    fireEvent.click(screen.getByRole('button', { name: 'H1' }));
    await waitFor(() => {
      expect(container.querySelector('.tiptap h1')?.textContent).toContain('甲文件独有正文');
    });
    // Still inside 200ms debounce window -> store has not received A's edit yet
    expect(useAppStore.getState().openFiles.find((f) => f.path === PATH_A)?.content).toBe(
      CONTENT_A,
    );

    // Switch tab immediately via Ctrl+Tab (cycleActiveFile)
    act(() => {
      useAppStore.getState().cycleActiveFile(1);
    });

    await waitFor(() => {
      expect(container.querySelector('.tiptap')?.textContent).toContain('乙文件独有正文');
    });
    // Wait past the 200ms debounce window to confirm no stale timer overwrites B
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 260));
    });

    const tabA = useAppStore.getState().openFiles.find((f) => f.path === PATH_A)!;
    const tabB = useAppStore.getState().openFiles.find((f) => f.path === PATH_B)!;

    // A received its own edit with its own frontmatter & chapter marker — zero B leakage
    expect(tabA.content.startsWith(FM_A)).toBe(true);
    expect(tabA.content).toContain(M_A);
    expect(tabA.content).toContain('# 甲文件独有正文');
    expect(tabA.content).not.toContain(FM_B);
    expect(tabA.content).not.toContain(M_B);
    expect(tabA.content).not.toContain('乙文件独有正文');

    // B's store content and live editor DOM remain 100% B — zero A leakage
    expect(tabB.content).toBe(CONTENT_B);
    expect(container.querySelector('.tiptap')?.textContent).toContain('乙文件独有正文');
    expect(container.querySelector('.tiptap')?.textContent).not.toContain('甲文件独有正文');
    expect(container.querySelector('.tiptap h1')).toBeNull();
  });

  it('[P0 #1] TextFileEditor key={file.id} isolates MarkdownEditor instances on raw activeFilePath switch inside 200ms debounce window', async () => {
    useAppStore.setState({
      openFiles: [makeTab('tab-a2', PATH_A, CONTENT_A), makeTab('tab-b2', PATH_B, CONTENT_B)],
      activeFilePath: PATH_A,
    } as never);

    const { container } = render(<ActiveTextEditorHarness />);
    await waitFor(() => {
      expect(container.querySelector('.tiptap')?.textContent).toContain('甲文件独有正文');
    });

    fireEvent.click(screen.getByRole('button', { name: 'H1' }));
    await waitFor(() => {
      expect(container.querySelector('.tiptap h1')?.textContent).toContain('甲文件独有正文');
    });

    // Switch activeFilePath directly (no pre-flush), forcing unmount-flush of MarkdownEditor(A)
    act(() => {
      useAppStore.setState({ activeFilePath: PATH_B });
    });

    await waitFor(() => {
      expect(container.querySelector('.tiptap')?.textContent).toContain('乙文件独有正文');
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 260));
    });

    const tabA = useAppStore.getState().openFiles.find((f) => f.path === PATH_A)!;
    const tabB = useAppStore.getState().openFiles.find((f) => f.path === PATH_B)!;

    expect(tabA.content.startsWith(FM_A)).toBe(true);
    expect(tabA.content).toContain(M_A);
    expect(tabA.content).toContain('# 甲文件独有正文');
    expect(tabA.content).not.toContain(M_B);
    expect(tabB.content).toBe(CONTENT_B);
    expect(container.querySelector('.tiptap')?.textContent).not.toContain('甲文件独有正文');
  });

  it('[P0 #1 defense-in-depth] Unkeyed MarkdownEditor never leaks A body into B liveBodyRef or splices B markers into A during unmount flush', async () => {
    useAppStore.setState({
      openFiles: [makeTab('tab-a3', PATH_A, CONTENT_A), makeTab('tab-b3', PATH_B, CONTENT_B)],
      activeFilePath: PATH_A,
    } as never);

    const { container } = render(<UnkeyedMarkdownHarness />);
    await waitFor(() => {
      expect(container.querySelector('.tiptap')?.textContent).toContain('甲文件独有正文');
    });

    // Pending 200ms edit in File A
    fireEvent.click(screen.getByRole('button', { name: 'H1' }));
    await waitFor(() => {
      expect(container.querySelector('.tiptap h1')?.textContent).toContain('甲文件独有正文');
    });

    // Switch directly without key on MarkdownEditor: TiptapEditor(A) unmounts while MarkdownEditor renders B
    act(() => {
      useAppStore.setState({ activeFilePath: PATH_B });
    });

    await waitFor(() => {
      expect(container.querySelector('.tiptap')?.textContent).toContain('乙文件独有正文');
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 260));
    });

    const tabA = useAppStore.getState().openFiles.find((f) => f.path === PATH_A)!;
    const tabB = useAppStore.getState().openFiles.find((f) => f.path === PATH_B)!;
    expect(tabA.content.startsWith(FM_A)).toBe(true);
    expect(tabA.content).toContain(M_A);
    expect(tabA.content).toContain('# 甲文件独有正文');
    expect(tabA.content).not.toContain(M_B);
    expect(tabA.content).not.toContain(FM_B);

    expect(tabB.content).toBe(CONTENT_B);
    expect(container.querySelector('.tiptap')?.textContent).toContain('乙文件独有正文');
    expect(container.querySelector('.tiptap')?.textContent).not.toContain('甲文件独有正文');

    // Editing File B afterward writes B with B's own frontmatter & markers once the idle debounce elapses
    fireEvent.click(screen.getByRole('button', { name: 'H1' }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1300));
    });
    const tabBAfter = useAppStore.getState().openFiles.find((f) => f.path === PATH_B)!;
    expect(tabBAfter.content.startsWith(FM_B)).toBe(true);
    expect(tabBAfter.content).toContain(M_B);
    expect(tabBAfter.content).toContain('# 乙文件独有正文');
    expect(tabBAfter.content).not.toContain(M_A);
  });

  // ── P2 #5: All 4 close entrypoints flush pending 200ms edits and trigger dirty prompt ──

  it('[P2 #5] requestCloseFile, closeOtherFiles, closeFilesToRight, and closeAllFiles flush 200ms debounced edits and prompt dirty confirmation', async () => {
    // 1. requestCloseFile inside 200ms window on TiptapEditor
    useAppStore.setState({
      openFiles: [makeTab('c1-a', PATH_A, CONTENT_A)],
      activeFilePath: PATH_A,
    } as never);
    const view1 = render(<ActiveTextEditorHarness />);
    await waitFor(() => {
      expect(view1.container.querySelector('.tiptap')?.textContent).toContain('甲文件独有正文');
    });
    fireEvent.click(screen.getByRole('button', { name: 'H1' }));
    await waitFor(() => {
      expect(view1.container.querySelector('.tiptap h1')).toBeTruthy();
    });
    expect(useAppStore.getState().openFiles[0]!.content).toBe(CONTENT_A); // still debounced

    act(() => {
      useAppStore.getState().requestCloseFile(PATH_A);
    });
    expect(useAppStore.getState().pendingCloseConfirm).toBe(PATH_A);
    expect(useAppStore.getState().openFiles).toHaveLength(1);
    expect(useAppStore.getState().openFiles[0]!.content).toContain('# 甲文件独有正文');
    view1.unmount();

    // 2. closeOtherFiles inside 200ms window on TiptapEditor
    useAppStore.setState({
      openFiles: [makeTab('c2-b', PATH_B, CONTENT_B), makeTab('c2-a', PATH_A, CONTENT_A)],
      activeFilePath: PATH_A,
      pendingCloseConfirm: null,
      pendingBulkClose: null,
    } as never);
    const view2 = render(<ActiveTextEditorHarness />);
    await waitFor(() => {
      expect(view2.container.querySelector('.tiptap')?.textContent).toContain('甲文件独有正文');
    });
    fireEvent.click(screen.getByRole('button', { name: 'H1' }));
    await waitFor(() => {
      expect(view2.container.querySelector('.tiptap h1')).toBeTruthy();
    });

    act(() => {
      useAppStore.getState().closeOtherFiles(PATH_B);
    });
    expect(useAppStore.getState().pendingBulkClose).toEqual({
      dirtyPaths: [PATH_A],
      action: 'other',
      keepPath: PATH_B,
    });
    expect(useAppStore.getState().openFiles.find((f) => f.path === PATH_A)?.content).toContain(
      '# 甲文件独有正文',
    );
    view2.unmount();

    // 3. closeFilesToRight inside 200ms window on TiptapEditor
    useAppStore.setState({
      openFiles: [makeTab('c3-b', PATH_B, CONTENT_B), makeTab('c3-a', PATH_A, CONTENT_A)],
      activeFilePath: PATH_A,
      pendingCloseConfirm: null,
      pendingBulkClose: null,
    } as never);
    const view3 = render(<ActiveTextEditorHarness />);
    await waitFor(() => {
      expect(view3.container.querySelector('.tiptap')?.textContent).toContain('甲文件独有正文');
    });
    fireEvent.click(screen.getByRole('button', { name: 'H1' }));
    await waitFor(() => {
      expect(view3.container.querySelector('.tiptap h1')).toBeTruthy();
    });

    act(() => {
      useAppStore.getState().closeFilesToRight(PATH_B);
    });
    expect(useAppStore.getState().pendingBulkClose).toEqual({
      dirtyPaths: [PATH_A],
      action: 'right',
      keepPath: PATH_B,
    });
    expect(useAppStore.getState().openFiles.find((f) => f.path === PATH_A)?.content).toContain(
      '# 甲文件独有正文',
    );
    view3.unmount();

    // 4. closeAllFiles inside 200ms window on CodeEditor
    useAppStore.setState({
      openFiles: [makeTab('c4-y', PATH_YAML, 'name: old\n')],
      activeFilePath: PATH_YAML,
      pendingCloseConfirm: null,
      pendingBulkClose: null,
    } as never);
    const view4 = render(<ActiveCodeEditorHarness />);
    const ta = view4.container.querySelector(
      'textarea.code-editor-textarea',
    ) as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: 'name: edited-in-window\n' } });
    expect(useAppStore.getState().openFiles[0]!.content).toBe('name: old\n'); // still debounced

    act(() => {
      useAppStore.getState().closeAllFiles();
    });
    expect(useAppStore.getState().pendingBulkClose).toEqual({
      dirtyPaths: [PATH_YAML],
      action: 'all',
    });
    expect(useAppStore.getState().openFiles[0]!.content).toBe('name: edited-in-window\n');
    view4.unmount();
  });

  // ── P1 #3: CodeEditor no per-keystroke localStorage / setSelectionRange caret steal, plus 00000 sandbox readOnly ──

  it('[P1 #3] CodeEditor restores viewport only on file switch, never calls setSelectionRange or localStorage per keystroke/IME, and trailing-debounces viewport sync', () => {
    vi.useFakeTimers();

    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    const flushRaf = () => {
      while (rafQueue.length > 0) {
        const cb = rafQueue.shift()!;
        cb(performance.now());
      }
    };

    const setSelectionSpy = vi.spyOn(HTMLTextAreaElement.prototype, 'setSelectionRange');
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

    useAppStore.setState({
      openFiles: [
        makeTab('code-1', PATH_YAML, 'alpha: 1\nbeta: 2\n', {
          selectionStart: 3,
          selectionEnd: 5,
          scrollTop: 42,
        }),
        makeTab('code-2', '/proj/other.yaml', 'gamma: 3\ndelta: 4\n', {
          selectionStart: 1,
          selectionEnd: 4,
          scrollTop: 18,
        }),
      ],
      activeFilePath: PATH_YAML,
    } as never);

    const { container } = render(<ActiveCodeEditorHarness />);
    const ta = container.querySelector('textarea.code-editor-textarea') as HTMLTextAreaElement;

    // Initial mount restores persisted selection & scroll once
    act(() => {
      flushRaf();
    });
    expect(setSelectionSpy).toHaveBeenCalledTimes(1);
    expect(setSelectionSpy).toHaveBeenCalledWith(3, 5);
    expect(ta.scrollTop).toBe(42);

    setSelectionSpy.mockClear();
    setItemSpy.mockClear();

    // Rapid typing + Chinese IME composition
    const inputs = ['alpha: 12\nbeta: 2\n', 'alpha: 123\nbeta: 2\n', 'alpha: 1234\nbeta: 2\n'];
    for (let i = 0; i < inputs.length; i++) {
      act(() => {
        ta.selectionStart = 9 + i;
        ta.selectionEnd = 9 + i;
        fireEvent.change(ta, { target: { value: inputs[i] } });
        vi.advanceTimersByTime(40);
        flushRaf();
      });
    }

    // Chinese IME composition must never be interrupted by setSelectionRange or localStorage writes
    act(() => {
      fireEvent.compositionStart(ta);
      fireEvent.change(ta, { target: { value: 'alpha: 1234ni\nbeta: 2\n' } });
      ta.selectionStart = 12;
      ta.selectionEnd = 12;
      fireEvent.select(ta);
      vi.advanceTimersByTime(40);
      flushRaf();
      fireEvent.compositionEnd(ta);
      fireEvent.change(ta, { target: { value: 'alpha: 1234你好\nbeta: 2\n' } });
      ta.selectionStart = 13;
      ta.selectionEnd = 13;
      fireEvent.select(ta);
      flushRaf();
    });

    // Zero setSelectionRange steals and zero localStorage writes during active typing/IME window
    expect(setSelectionSpy).not.toHaveBeenCalled();
    expect(setItemSpy).not.toHaveBeenCalled();

    // Advance past the 280ms trailing viewport debounce -> persists final viewport ONCE, still zero setSelectionRange!
    act(() => {
      vi.advanceTimersByTime(320);
      flushRaf();
    });
    expect(setSelectionSpy).not.toHaveBeenCalled();
    expect(setItemSpy).toHaveBeenCalledTimes(1);

    const saved = loadProjectSession('/proj');
    const savedTab = saved?.openFiles.find((f) => f.path === PATH_YAML);
    expect(savedTab).toMatchObject({ selectionStart: 13, selectionEnd: 13 });

    // Blur flushes pending debounced viewport to store immediately without waiting 280ms
    act(() => {
      ta.selectionStart = 5;
      ta.selectionEnd = 8;
      ta.scrollTop = 99;
      fireEvent.select(ta);
      fireEvent.blur(ta);
    });
    expect(useAppStore.getState().openFiles.find((f) => f.path === PATH_YAML)).toMatchObject({
      selectionStart: 5,
      selectionEnd: 8,
      scrollTop: 99,
    });
    expect(setSelectionSpy).not.toHaveBeenCalled();

    // Switching to another file restores that second file's viewport once
    act(() => {
      useAppStore.getState().cycleActiveFile(1);
    });
    act(() => {
      flushRaf();
    });
    expect(setSelectionSpy).toHaveBeenCalledTimes(1);
    expect(setSelectionSpy).toHaveBeenCalledWith(1, 4);
  });

  it('[P1 #3] fileTabsSlice.updateFileViewport ignores partial no-ops and throttles rapid burst localStorage persistence', () => {
    vi.useFakeTimers();
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

    useAppStore.getState().openFile(PATH_YAML, 'config.yaml', 'key: value\n');
    setItemSpy.mockClear();

    // First viewport update persists immediately (leading edge)
    useAppStore
      .getState()
      .updateFileViewport(PATH_YAML, { selectionStart: 1, selectionEnd: 1, scrollTop: 10 });
    expect(setItemSpy).toHaveBeenCalledTimes(1);

    // Partial same-value update must be a strict no-op (no openFiles churn, no localStorage write)
    const openFilesBefore = useAppStore.getState().openFiles;
    useAppStore.getState().updateFileViewport(PATH_YAML, { scrollTop: 10 });
    expect(useAppStore.getState().openFiles).toBe(openFilesBefore);
    expect(setItemSpy).toHaveBeenCalledTimes(1);

    // Rapid burst of 8 distinct viewport updates within 80ms -> coalesced to ONE trailing persist
    for (let i = 2; i <= 9; i++) {
      vi.advanceTimersByTime(10);
      useAppStore.getState().updateFileViewport(PATH_YAML, {
        selectionStart: i,
        selectionEnd: i,
        scrollTop: i * 10,
      });
    }
    expect(setItemSpy).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(260);
    expect(setItemSpy).toHaveBeenCalledTimes(2);
    expect(loadProjectSession('/proj')?.openFiles[0]).toMatchObject({
      selectionStart: 9,
      selectionEnd: 9,
      scrollTop: 90,
    });
  });

  it('[P1 #3] CodeEditor enforces readOnly={true} in 00000 sandbox showcase and prevents localContent drift', () => {
    const updateFileContent = vi.fn();
    // Switch project first so projectSubscription's runProjectResets fires before seeding openFiles
    useAppStore.setState({
      currentProject: {
        name: '00000 示范书',
        path: '/showcase/00000',
        type: 'novel',
        isSandboxShowcase: true,
      },
    } as never);
    useAppStore.setState({
      openFiles: [makeTab('sb-1', '/showcase/00000/config.yaml', 'sandbox: immutable\n')],
      activeFilePath: '/showcase/00000/config.yaml',
      updateFileContent,
    } as never);

    const { container } = render(<ActiveCodeEditorHarness />);
    const ta = container.querySelector('textarea.code-editor-textarea') as HTMLTextAreaElement;
    expect(ta.readOnly).toBe(true);
    expect(ta.value).toBe('sandbox: immutable\n');

    // Attempted edit & Ctrl+Z / Ctrl+H must not mutate localContent or invoke store write
    fireEvent.change(ta, { target: { value: 'sandbox: mutated\n' } });
    fireEvent.keyDown(ta, { key: 'z', ctrlKey: true });
    fireEvent.keyDown(ta, { key: 'h', ctrlKey: true });

    expect(ta.value).toBe('sandbox: immutable\n');
    expect(updateFileContent).not.toHaveBeenCalled();
  });
});
