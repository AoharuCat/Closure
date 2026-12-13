import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Editor } from '@tiptap/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeEditor } from '../src/features/editor/file-editor/CodeEditor';
import { OutlineEditor } from '../src/features/editor/OutlineEditor';
import { TiptapEditor } from '../src/features/editor/TiptapEditor';
import { resetActivePhaseTracking } from '../src/features/editor/outlinePanelModel';
import { TopBar } from '../src/features/top-bar/TopBar';
import { flushAllBeforeSaveOrCommit } from '../src/shared/hooks/useCloseGuard';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { flushPendingEditorContent } from '../src/shared/store/editorContentFlush';
import type { FileTab } from '../src/shared/store/fileTabsSlice';
import {
  hasPendingEdits,
  resetPendingEditCoordinatorForTests,
} from '../src/shared/store/pendingEditCoordinator';
import { useToastStore } from '../src/shared/store/toastStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';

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

async function clickTopBarEditAction(labelKey: 'topbar.undo' | 'topbar.redo') {
  const editBtn = screen.getByRole('button', { name: translate('zh-CN', 'topbar.menuEdit') });
  fireEvent.mouseDown(editBtn);
  fireEvent.click(editBtn);
  const item = await screen.findByRole('menuitem', {
    name: new RegExp(translate('zh-CN', labelKey)),
  });
  fireEvent.click(item);
  await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
}

describe('Round 18 (P1C14) — Tiptap IME setOptions preservation, OutlineEditor flush barriers & CodeEditor TopBar undo/CapsLock', () => {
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
    resetActivePhaseTracking();
    resetPendingEditCoordinatorForTests();
    useToastStore.setState({ toasts: [] });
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
        readDirectory: vi.fn(async () => []),
        wordCount: vi.fn(async () => 0),
      },
      setting: {
        syncField: vi.fn(async () => ({ ok: true })),
      },
      project: {
        watchProject: vi.fn(async () => {}),
        unwatchProject: vi.fn(async () => {}),
        loadProjectDocument: vi.fn(async () => null),
        touchProjectRegistration: vi.fn(async () => {}),
      },
      assets: {
        listTasks: vi.fn(async () => []),
      },
      git: {
        gitIsRepo: vi.fn(async () => false),
      },
      agent: {
        onToolEvent: vi.fn(() => () => {}),
      },
    };

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: 'p-r18-a',
        name: 'Project A',
        path: '/proj-r18-a',
        type: 'novel',
      },
      projectDocumentHydrated: true,
      openFiles: [],
      activeFilePath: null,
      findRequest: null,
      spellCheck: false,
      agentRunStates: {},
    } as never);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetPendingEditCoordinatorForTests();
    useAppStore.setState(origAppState, true);
  });

  // ── Micro P1 #1: TiptapEditor preserves handleDOMEvents across mount/spellCheck toggle & applies deferred IME sync ──

  it('[Micro P1 #1] TiptapEditor preserves ProseMirror handleDOMEvents across mount and spellCheck toggles, and applies deferred external content after Chinese IME compositionend', async () => {
    const setOptionsSpy = vi.spyOn(Editor.prototype, 'setOptions');

    const { container, rerender } = render(
      <TiptapEditor content="初始章节正文。" format="markdown" editable externalSyncVersion={0} />,
    );

    const prose = await waitFor(() => {
      const el = container.querySelector('.ProseMirror') as HTMLElement | null;
      expect(el?.textContent).toContain('初始章节正文。');
      return el!;
    });

    // Mount effect ran setOptions(spellCheck=false); toggle spellCheck true -> false to exercise reactive setOptions
    expect(prose.getAttribute('spellcheck')).toBe('false');
    act(() => {
      useAppStore.setState({ spellCheck: true } as never);
    });
    await waitFor(() => {
      expect(prose.getAttribute('spellcheck')).toBe('true');
    });
    act(() => {
      useAppStore.setState({ spellCheck: false } as never);
    });
    await waitFor(() => {
      expect(prose.getAttribute('spellcheck')).toBe('false');
    });

    // Verify EVERY setOptions call with editorProps preserved handleDOMEvents, and the live Editor + ProseMirror view retain them
    const editorPropsCalls = setOptionsSpy.mock.calls.filter(([opts]) =>
      Boolean(opts?.editorProps),
    );
    expect(editorPropsCalls.length).toBeGreaterThanOrEqual(3);
    for (const [opts] of editorPropsCalls) {
      expect(typeof opts?.editorProps?.handleDOMEvents?.compositionstart).toBe('function');
      expect(typeof opts?.editorProps?.handleDOMEvents?.compositionend).toBe('function');
    }
    const liveEditor = setOptionsSpy.mock.instances.at(-1) as Editor | undefined;
    expect(typeof liveEditor?.options?.editorProps?.handleDOMEvents?.compositionstart).toBe(
      'function',
    );
    expect(typeof liveEditor?.options?.editorProps?.handleDOMEvents?.compositionend).toBe(
      'function',
    );
    expect(typeof liveEditor?.view?.props?.handleDOMEvents?.compositionstart).toBe('function');
    expect(typeof liveEditor?.view?.props?.handleDOMEvents?.compositionend).toBe('function');

    // 1. Enter Chinese IME composition on .ProseMirror; external content arrives -> deferred while composing
    fireEvent.compositionStart(prose);
    rerender(
      <TiptapEditor
        content="外部同步后的全新章节正文（组合结束落地）。"
        format="markdown"
        editable
        externalSyncVersion={1}
      />,
    );
    expect(prose.textContent).toContain('初始章节正文。');
    expect(prose.textContent).not.toContain('外部同步后的全新章节正文');

    // End Chinese IME composition -> deferred external update MUST land immediately
    fireEvent.compositionEnd(prose);
    await waitFor(() => {
      expect(prose.textContent).toContain('外部同步后的全新章节正文（组合结束落地）。');
    });

    // 2. Direct ProseMirror handleDOMEvents path (without React capture) also consumes deferred sync
    liveEditor!.view.props.handleDOMEvents!.compositionstart!(
      liveEditor!.view,
      new CompositionEvent('compositionstart'),
    );
    rerender(
      <TiptapEditor
        content="ProseMirror原生handleDOMEvents同步正文。"
        format="markdown"
        editable
        externalSyncVersion={2}
      />,
    );
    expect(prose.textContent).not.toContain('ProseMirror原生handleDOMEvents同步正文。');
    liveEditor!.view.props.handleDOMEvents!.compositionend!(
      liveEditor!.view,
      new CompositionEvent('compositionend'),
    );
    await waitFor(() => {
      expect(prose.textContent).toContain('ProseMirror原生handleDOMEvents同步正文。');
    });

    // 3. Defense-in-depth: compositionStart/compositionEnd directly on .tiptap-wrapper (onCompositionEndCapture)
    const wrapper = container.querySelector('.tiptap-wrapper') as HTMLElement;
    fireEvent.compositionStart(wrapper);
    rerender(
      <TiptapEditor
        content="捕获阶段兜底同步正文。"
        format="markdown"
        editable
        externalSyncVersion={3}
      />,
    );
    expect(prose.textContent).not.toContain('捕获阶段兜底同步正文。');

    fireEvent.compositionEnd(wrapper);
    await waitFor(() => {
      expect(prose.textContent).toContain('捕获阶段兜底同步正文。');
    });
  });

  // ── Micro P1 #2: OutlineEditor 500ms debounce registered on editorContentFlush & pendingEditCoordinator ──

  it('[Micro P1 #2] OutlineEditor flushes pending 500ms debounced edits immediately on flushPendingEditorContent() and flushAllBeforeSaveOrCommit() without duplicate writes', async () => {
    vi.useFakeTimers();
    const syncFieldMock = (
      window.closureDesktop as unknown as { setting: { syncField: ReturnType<typeof vi.fn> } }
    ).setting.syncField;

    useAppStore.setState({
      projectDocumentHydrated: true,
      creativeFields: {
        outline: {
          story_type: '悬疑',
          phases: [{ id: 'p1', title: '第一卷' }],
        },
        episode_outlines: [],
      },
      outlineView: {
        selectedPhaseId: null,
        detailOpen: false,
        draftsOpen: { characters: false, arc: false, pacing: false },
        viewMode: 'grid',
      },
      outlineViewHydratedPath: '/proj-r18-a',
      viewMode: 'grid',
      inspectorTarget: null,
    } as never);

    const { container } = render(<OutlineEditor />);
    const storyTypeInput = container.querySelector(
      '#outline-core-story-type',
    ) as HTMLTextAreaElement;
    expect(storyTypeInput).toBeTruthy();

    // 1. Edit within 500ms debounce window -> store not updated yet, but hasPendingEdits() reports dirty
    fireEvent.change(storyTypeInput, { target: { value: '悬疑·硬核推理' } });
    expect(
      (useAppStore.getState().creativeFields.outline as { story_type?: string }).story_type,
    ).toBe('悬疑');
    expect(hasPendingEdits()).toBe(true);
    expect(syncFieldMock).not.toHaveBeenCalled();

    // Immediate flush via flushPendingEditorContent() writes creativeFields.outline & syncs to disk
    act(() => {
      flushPendingEditorContent();
    });
    expect(
      (useAppStore.getState().creativeFields.outline as { story_type?: string }).story_type,
    ).toBe('悬疑·硬核推理');
    expect(hasPendingEdits()).toBe(false);
    expect(syncFieldMock).toHaveBeenCalledTimes(1);
    expect(syncFieldMock).toHaveBeenLastCalledWith(
      '/proj-r18-a',
      'outline',
      expect.objectContaining({ story_type: '悬疑·硬核推理' }),
    );

    // Advancing past 500ms must NOT emit a duplicate write
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(syncFieldMock).toHaveBeenCalledTimes(1);

    // 2. Edit again within 500ms window and invoke flushAllBeforeSaveOrCommit() (Ctrl+S / window close barrier)
    fireEvent.change(storyTypeInput, { target: { value: '悬疑·本格派终稿' } });
    expect(
      (useAppStore.getState().creativeFields.outline as { story_type?: string }).story_type,
    ).toBe('悬疑·硬核推理');
    expect(hasPendingEdits()).toBe(true);

    let barrierResult!: Awaited<ReturnType<typeof flushAllBeforeSaveOrCommit>>;
    await act(async () => {
      barrierResult = await flushAllBeforeSaveOrCommit({ restoreFocus: false });
    });
    expect(barrierResult.failed).toEqual([]);
    expect(barrierResult.pendingEditFailures).toEqual([]);
    expect(barrierResult.error).toBeUndefined();
    expect(
      (useAppStore.getState().creativeFields.outline as { story_type?: string }).story_type,
    ).toBe('悬疑·本格派终稿');
    expect(hasPendingEdits()).toBe(false);
    expect(syncFieldMock).toHaveBeenCalledTimes(2);
    expect(syncFieldMock).toHaveBeenLastCalledWith(
      '/proj-r18-a',
      'outline',
      expect.objectContaining({ story_type: '悬疑·本格派终稿' }),
    );
  });

  it('[Micro P1 #2] OutlineEditor flushes Project A draft before openProject(B) switch and never leaks Project A draft into Project B on raw project switch', async () => {
    vi.useFakeTimers();
    const syncFieldMock = (
      window.closureDesktop as unknown as { setting: { syncField: ReturnType<typeof vi.fn> } }
    ).setting.syncField;

    useAppStore.setState({
      projectDocumentHydrated: true,
      creativeFields: {
        outline: {
          story_type: '甲书旧类型',
          phases: [{ id: 'pa-1', title: '甲卷' }],
        },
        episode_outlines: [],
      },
      outlineView: {
        selectedPhaseId: null,
        detailOpen: false,
        draftsOpen: { characters: false, arc: false, pacing: false },
        viewMode: 'grid',
      },
      outlineViewHydratedPath: '/proj-r18-a',
      viewMode: 'grid',
      inspectorTarget: null,
    } as never);

    const { container } = render(<OutlineEditor />);
    const input = container.querySelector('#outline-core-story-type') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '甲书切项前待落盘草稿' } });
    expect(syncFieldMock).not.toHaveBeenCalled();

    // Switch A -> B via openProject(B): flushPendingEditorContent chain flushes A to '/proj-r18-a' BEFORE switching to B
    await act(async () => {
      const res = await useAppStore.getState().openProject({
        projectId: 'p-r18-b',
        name: 'Project B',
        path: '/proj-r18-b',
        type: 'novel',
      });
      expect(res.opened).toBe(true);
    });

    expect(syncFieldMock).toHaveBeenCalledTimes(1);
    expect(syncFieldMock).toHaveBeenCalledWith(
      '/proj-r18-a',
      'outline',
      expect.objectContaining({ story_type: '甲书切项前待落盘草稿' }),
    );
    expect(useAppStore.getState().currentProject?.path).toBe('/proj-r18-b');
    expect(useAppStore.getState().creativeFields.outline).toBeUndefined();

    // Now hydrate Project B, type a draft for B, then perform a raw setState switch to C without openProject/closeProject
    syncFieldMock.mockClear();
    act(() => {
      useAppStore.setState({
        projectDocumentHydrated: true,
        creativeFields: {
          outline: { story_type: '乙书旧类型', phases: [] },
        },
        outlineViewHydratedPath: '/proj-r18-b',
        viewMode: 'grid',
      } as never);
    });
    const inputB = container.querySelector('#outline-core-story-type') as HTMLTextAreaElement;
    fireEvent.change(inputB, { target: { value: '乙书不应串入丙书' } });

    act(() => {
      useAppStore.setState({
        currentProject: {
          projectId: 'p-r18-c',
          name: 'Project C',
          path: '/proj-r18-c',
          type: 'novel',
        },
      } as never);
    });
    act(() => {
      useAppStore.setState({
        projectDocumentHydrated: true,
        creativeFields: { outline: { story_type: '丙书原稿', phases: [] } },
        outlineViewHydratedPath: '/proj-r18-c',
        viewMode: 'grid',
      } as never);
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(syncFieldMock).not.toHaveBeenCalledWith(
      '/proj-r18-c',
      expect.anything(),
      expect.anything(),
    );
    expect(
      (useAppStore.getState().creativeFields.outline as { story_type?: string }).story_type,
    ).toBe('丙书原稿');

    // Also verify closeProject() flushes pending 500ms edit for Project C before closing
    const inputC = container.querySelector('#outline-core-story-type') as HTMLTextAreaElement;
    fireEvent.change(inputC, { target: { value: '丙书关闭前草稿' } });
    expect(syncFieldMock).not.toHaveBeenCalledWith(
      '/proj-r18-c',
      expect.anything(),
      expect.anything(),
    );
    await act(async () => {
      const closed = await useAppStore.getState().closeProject();
      expect(closed.closed).toBe(true);
    });
    expect(syncFieldMock).toHaveBeenCalledWith(
      '/proj-r18-c',
      'outline',
      expect.objectContaining({ story_type: '丙书关闭前草稿' }),
    );
  });

  // ── Micro P2 #4: CodeEditor TopBar Edit -> Undo/Redo routing + Split isolation + CapsLock Ctrl+F / Ctrl+H ──

  it('[Micro P2 #4] TopBar Edit -> Undo/Redo genuinely drives controlled CodeEditor undo/redo stacks without breaking TiptapEditor or native <input> fields', async () => {
    const origExecCommand = (document as unknown as { execCommand?: unknown }).execCommand;
    const execCommandMock = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: execCommandMock,
    });

    try {
      const filePath = '/proj-r18-a/settings.yaml';
      const initialYaml = 'title: 初始稿\n';
      const tab = makeTab('code-undo-1', filePath, initialYaml);
      useAppStore.setState({
        openFiles: [tab],
        activeFilePath: filePath,
      } as never);

      function ActiveCodeEditorHarness() {
        const active = useAppStore((s) => s.openFiles.find((f) => f.path === filePath));
        if (!active) return null;
        return <CodeEditor file={active} />;
      }

      const { container } = render(
        <ClosureFluentProvider>
          <TopBar />
          <div data-testid="pane-tiptap">
            <TiptapEditor content="<p>富文本原句</p>" format="html" editable />
          </div>
          <div data-testid="pane-code">
            <ActiveCodeEditorHarness />
          </div>
          <input data-testid="plain-native-input" defaultValue="原生输入框" />
        </ClosureFluentProvider>,
      );

      await waitFor(() => {
        expect(container.querySelector('.tiptap p')?.textContent).toBe('富文本原句');
      });

      const codeTextarea = container.querySelector(
        'textarea.code-editor-textarea',
      ) as HTMLTextAreaElement;
      const plainInput = screen.getByTestId('plain-native-input') as HTMLInputElement;

      // 1. Edit CodeEditor (controlled textarea) and trigger TopBar Edit -> Undo / Redo
      codeTextarea.focus();
      fireEvent.change(codeTextarea, { target: { value: 'title: 第一次修改\n' } });
      expect(codeTextarea.value).toBe('title: 第一次修改\n');

      await clickTopBarEditAction('topbar.undo');
      await waitFor(() => {
        expect(codeTextarea.value).toBe(initialYaml);
      });
      expect(useAppStore.getState().openFiles[0]?.content).toBe(initialYaml);
      expect(execCommandMock).not.toHaveBeenCalled();

      await clickTopBarEditAction('topbar.redo');
      await waitFor(() => {
        expect(codeTextarea.value).toBe('title: 第一次修改\n');
      });
      expect(useAppStore.getState().openFiles[0]?.content).toBe('title: 第一次修改\n');
      expect(execCommandMock).not.toHaveBeenCalled();

      // 2. Focus TiptapEditor, make a real history edit (H1), and trigger TopBar Undo -> only TiptapEditor undoes!
      const h1Btn = screen.getByRole('button', { name: 'H1' });
      fireEvent.click(h1Btn);
      await waitFor(() => {
        expect(container.querySelector('.tiptap h1')?.textContent).toBe('富文本原句');
      });

      await clickTopBarEditAction('topbar.undo');
      await waitFor(() => {
        expect(container.querySelector('.tiptap h1')).toBeNull();
        expect(container.querySelector('.tiptap p')?.textContent).toBe('富文本原句');
      });
      // CodeEditor remains at its redone state!
      expect(codeTextarea.value).toBe('title: 第一次修改\n');

      // 3. Focus FindReplaceBar's native <input> inside TiptapEditor -> TopBar Undo uses native execCommand, NOT Tiptap/CodeEditor!
      fireEvent.keyDown(container.querySelector('.tiptap-wrapper') as HTMLElement, {
        key: 'F',
        ctrlKey: true,
      });
      const findInput = await screen.findByPlaceholderText('查找…');
      findInput.focus();
      execCommandMock.mockClear();
      await clickTopBarEditAction('topbar.undo');
      expect(execCommandMock).toHaveBeenCalledWith('undo');
      expect(document.activeElement).toBe(findInput);
      expect(codeTextarea.value).toBe('title: 第一次修改\n');

      // 4. Focus external native <input> -> TopBar Undo uses native execCommand without mutating CodeEditor
      execCommandMock.mockClear();
      plainInput.focus();
      await clickTopBarEditAction('topbar.undo');
      expect(execCommandMock).toHaveBeenCalledWith('undo');
      expect(document.activeElement).toBe(plainInput);
      expect(codeTextarea.value).toBe('title: 第一次修改\n');

      // 5. Focus CodeEditor, then blur to document.body -> TopBar Undo routes to last-focused CodeEditor (target=null fallback)
      execCommandMock.mockClear();
      codeTextarea.focus();
      codeTextarea.blur();
      await clickTopBarEditAction('topbar.undo');
      await waitFor(() => {
        expect(codeTextarea.value).toBe(initialYaml);
      });
      expect(execCommandMock).not.toHaveBeenCalled();
    } finally {
      if (origExecCommand !== undefined) {
        Object.defineProperty(document, 'execCommand', {
          configurable: true,
          writable: true,
          value: origExecCommand,
        });
      } else {
        delete (document as unknown as { execCommand?: unknown }).execCommand;
      }
    }
  });

  it('[Micro P2 #4] CapsLock uppercase Ctrl+F / Ctrl+H opens Find/Replace in both CodeEditor and TiptapEditor without hijacking Ctrl+Shift+F', async () => {
    const file = makeTab('caps-1', '/proj-r18-a/notes.yaml', 'hero: lin\n');
    const { container } = render(
      <div>
        <div data-testid="caps-code">
          <CodeEditor file={file} />
        </div>
        <div data-testid="caps-tiptap">
          <TiptapEditor content="第一章正文" format="markdown" editable />
        </div>
      </div>,
    );

    const codePane = screen.getByTestId('caps-code');
    const tiptapPane = screen.getByTestId('caps-tiptap');
    const ta = codePane.querySelector('textarea.code-editor-textarea') as HTMLTextAreaElement;

    await waitFor(() => {
      expect(tiptapPane.querySelector('.tiptap')?.textContent).toContain('第一章正文');
    });
    const tiptapWrapper = tiptapPane.querySelector('.tiptap-wrapper') as HTMLElement;

    // Ctrl+Shift+F must NOT open local Find bar
    fireEvent.keyDown(ta, { key: 'F', ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(tiptapWrapper, { key: 'F', ctrlKey: true, shiftKey: true });
    expect(container.querySelectorAll('[role="search"]')).toHaveLength(0);

    // CapsLock ON: Ctrl+F with uppercase 'F' (shiftKey=false) opens Find bar in CodeEditor
    fireEvent.keyDown(ta, { key: 'F', ctrlKey: true });
    expect(within(codePane).getByRole('search')).toBeInTheDocument();
    expect(within(codePane).queryByPlaceholderText('替换为…')).toBeNull();
    fireEvent.keyDown(within(codePane).getByPlaceholderText('查找…'), { key: 'Escape' });
    expect(within(codePane).queryByRole('search')).toBeNull();

    // CapsLock ON: Ctrl+H with uppercase 'H' opens Replace bar in CodeEditor
    fireEvent.keyDown(ta, { key: 'H', ctrlKey: true });
    expect(within(codePane).getByPlaceholderText('替换为…')).toBeInTheDocument();
    fireEvent.keyDown(within(codePane).getByPlaceholderText('查找…'), { key: 'Escape' });
    expect(within(codePane).queryByRole('search')).toBeNull();

    // CapsLock ON: Ctrl+F and Ctrl+H in TiptapEditor
    fireEvent.keyDown(tiptapWrapper, { key: 'F', ctrlKey: true });
    expect(within(tiptapPane).getByRole('search')).toBeInTheDocument();
    expect(within(tiptapPane).queryByPlaceholderText('替换为…')).toBeNull();
    fireEvent.keyDown(within(tiptapPane).getByPlaceholderText('查找…'), { key: 'Escape' });

    fireEvent.keyDown(tiptapWrapper, { key: 'H', ctrlKey: true });
    expect(within(tiptapPane).getByPlaceholderText('替换为…')).toBeInTheDocument();
  });
});
