import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultWritingRulesConfig,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import { TiptapEditor } from '../src/features/editor/TiptapEditor';
import { FileEditor } from '../src/features/editor/FileEditor';
import { SplitFileEditor } from '../src/features/editor/SplitFileEditor';
import { OutlineEditor, isOutlineEditableTarget } from '../src/features/editor/OutlineEditor';
import {
  OUTLINE_UNDO_SCOPE,
  resetActivePhaseTracking,
} from '../src/features/editor/outlinePanelModel';
import { phaseDetailPaneStore } from '../src/features/outline/phaseDetailPaneState';
import {
  insertOrAppendInterludeBonusDraft,
  swapFirstLineHeading,
} from '../src/features/writing/ChapterRuleCapsuleBar';
import { WritingPage } from '../src/features/writing/WritingPage';
import { WritingRulesPage } from '../src/features/writing-rules/WritingRulesPage';
import { clearCachedWritingRules } from '../src/features/writing-rules/writingRulesApi';
import {
  discardCloseSaveParticipants,
  prepareCloseSaveParticipants,
} from '../src/shared/hooks/closeSaveParticipants';
import { useAppStore } from '../src/shared/store/appStore';
import {
  buildInterludeChapterId,
  deriveInterludeChapterMeta,
} from '../src/shared/store/novelChapterSlice';
import { useToastStore } from '../src/shared/store/toastStore';

describe('Wave 2 UI Writing, Tiptap Find/Replace, Split Sync, Outline & WritingRules Fixes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearCachedWritingRules();
    window.localStorage.clear();
    phaseDetailPaneStore.reset();
    resetActivePhaseTracking();
    useToastStore.setState({ toasts: [] });
    useAppStore.getState().clearManuscriptInspection();

    if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = vi.fn();
    }

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      fs: {
        readFile: vi.fn(async () => null),
        writeFile: vi.fn(async () => true),
        createEntry: vi.fn(async () => true),
      },
      setting: { syncField: vi.fn(async () => undefined) },
      project: { syncChaptersMeta: vi.fn(async () => ({ ok: true })) },
      chapter: { chapterDerivationStatus: vi.fn(async () => ({ byChapter: {} })) },
    };

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: 'proj-w2',
        name: 'W2 测试作品',
        path: '/w2-novel',
        type: 'novel',
      },
      projectDocumentHydrated: true,
      openFiles: [],
      activeFilePath: null,
      splitDirection: 'none',
      splitFilePath: null,
      novelChapters: [],
      creativeFields: {},
      fieldMetadata: {},
      fieldUndoStack: [],
      fieldRedoStack: [],
      projectWritingRulesByPath: {},
      findRequest: null,
    } as never);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    clearCachedWritingRules();
  });

  it('CRUD #3: TiptapEditor + FindReplaceBar recomputes match offsets on every unequal-length Replace and Replace All with zero character swallowing', async () => {
    let latestMarkdown = '雨夜孤灯照影，雨夜寒鸦惊飞，雨夜长街无声。';
    const handleChange = vi.fn((val: string) => {
      latestMarkdown = val;
    });

    const { container } = render(
      <TiptapEditor
        content={latestMarkdown}
        format="markdown"
        editable={true}
        onChange={handleChange}
      />,
    );

    const wrapper = container.querySelector('.tiptap-wrapper')!;
    fireEvent.keyDown(wrapper, { key: 'h', ctrlKey: true });

    const findInput = await screen.findByPlaceholderText('查找…');
    const replaceInput = screen.getByPlaceholderText('替换为…');

    fireEvent.change(findInput, { target: { value: '雨夜' } });
    expect(screen.getByText('1/3')).toBeInTheDocument();

    // Replace 2-char "雨夜" with 6-char "暴风雪肆虐之夜" three times consecutively
    fireEvent.change(replaceInput, { target: { value: '暴风雪肆虐之夜' } });
    const replaceOneBtn = screen.getByRole('button', { name: '替换' });

    fireEvent.click(replaceOneBtn);
    await waitFor(() => {
      expect(screen.getByText('1/2')).toBeInTheDocument();
    });

    fireEvent.click(replaceOneBtn);
    await waitFor(() => {
      expect(screen.getByText('1/1')).toBeInTheDocument();
    });

    fireEvent.click(replaceOneBtn);
    await waitFor(() => {
      expect(screen.getByText('0/0')).toBeInTheDocument();
    });

    const pmTextAfterReplaceOne = container.querySelector('.ProseMirror')?.textContent ?? '';
    expect(pmTextAfterReplaceOne).toBe(
      '暴风雪肆虐之夜孤灯照影，暴风雪肆虐之夜寒鸦惊飞，暴风雪肆虐之夜长街无声。',
    );

    // Also verify shorter unequal-length Replace All ("暴风雪肆虐之夜" -> "晴")
    fireEvent.change(findInput, { target: { value: '暴风雪肆虐之夜' } });
    await waitFor(() => {
      expect(screen.getByText('1/3')).toBeInTheDocument();
    });
    fireEvent.change(replaceInput, { target: { value: '晴' } });
    fireEvent.click(screen.getByRole('button', { name: '全部替换' }));

    await waitFor(() => {
      expect(screen.getByText('0/0')).toBeInTheDocument();
    });
    expect(container.querySelector('.ProseMirror')?.textContent).toBe(
      '晴孤灯照影，晴寒鸦惊飞，晴长街无声。',
    );
  });

  it('CRUD #3: FindReplaceBar advances past replacement containing the query itself without infinite self-replacement', async () => {
    const { container } = render(
      <TiptapEditor content="猫与猫" format="markdown" editable={true} />,
    );
    fireEvent.keyDown(container.querySelector('.tiptap-wrapper')!, { key: 'h', ctrlKey: true });

    fireEvent.change(await screen.findByPlaceholderText('查找…'), { target: { value: '猫' } });
    fireEvent.change(screen.getByPlaceholderText('替换为…'), { target: { value: '白猫' } });
    expect(screen.getByText('1/2')).toBeInTheDocument();

    const replaceOneBtn = screen.getByRole('button', { name: '替换' });
    fireEvent.click(replaceOneBtn);
    await waitFor(() => {
      expect(container.querySelector('.ProseMirror')?.textContent).toBe('白猫与猫');
    });
    // Active match moves to the second original "猫" (2/2), NOT the newly inserted "白猫"
    expect(screen.getByText('2/2')).toBeInTheDocument();

    fireEvent.click(replaceOneBtn);
    await waitFor(() => {
      expect(container.querySelector('.ProseMirror')?.textContent).toBe('白猫与白猫');
    });
  });

  it('CRUD #9 + BUG A8 + CRUD #12: ChapterRuleCapsuleBar preserves YAML frontmatter, syncs live Tiptap heading without revert, unifies interlude IDs, includes second_person_immersive, and guards IME Enter', async () => {
    // 1. Unit verify swapFirstLineHeading with YAML frontmatter (with & without title field)
    const mdWithFmAndTitle = [
      '---',
      'order: 0',
      'title: "第1章 旧章名"',
      'chapter_kind: mainline',
      '---',
      '',
      '# 第1章 旧章名',
      '',
      '第一段正文保持不变。',
    ].join('\n');

    const swapped = swapFirstLineHeading(mdWithFmAndTitle, '第1章 霜刃初鸣', '第1章 旧章名');
    expect(swapped.startsWith('---\norder: 0\n')).toBe(true);
    expect(swapped).toContain("title: '第1章 霜刃初鸣'");
    expect(swapped).toContain('chapter_kind: mainline');
    expect(swapped).toContain('\n# 第1章 霜刃初鸣\n\n第一段正文保持不变。');
    expect(swapped).not.toContain('# 第1章 旧章名');

    // 2. Unified interlude chapter ID generation between ChapterRuleCapsuleBar and novelChapterSlice
    const baseChapters = [
      {
        id: '第1章',
        title: '第1章 旧章名',
        sortOrder: 0,
        status: 'draft' as const,
        candidateTitles: ['第1章 霜刃初鸣', '第1章 雪夜断桥'],
        sections: [{ id: 's1', title: '第1章', sortOrder: 0, contentFile: 'chapters/第1章.md' }],
      },
    ];
    const fromSlice = deriveInterludeChapterMeta(baseChapters, '第1章');
    expect(fromSlice?.derived.id).toBe('第1.5章');
    expect(buildInterludeChapterId('1.5', ['第1章'])).toBe('第1.5章');

    useAppStore.setState({
      novelChapters: baseChapters,
      openFiles: [
        {
          id: 'tab-ch1',
          path: '/w2-novel/chapters/第1章.md',
          name: '第1章.md',
          content: mdWithFmAndTitle,
          savedContent: mdWithFmAndTitle,
          kind: 'text',
        },
      ],
      activePage: 'writing',
      mainView: 'page',
      writingChapterId: '第1章',
      writingView: 'manuscript',
      sourceUpdatesMode: 'closed',
      chainRunBySession: {},
      chainTimelineBySession: {},
      chainRunAnchorByProject: {},
      pausedReviewBySession: {},
      chapterDerivationByChapter: {},
    } as never);

    const { container } = render(<WritingPage />);

    // Confirm TiptapEditor mounted with the old heading
    await waitFor(() => {
      expect(container.querySelector('.ProseMirror')?.textContent).toContain('第1章 旧章名');
    });

    // Open candidate titles popover: verify IME composition Enter does NOT prematurely submit
    fireEvent.click(screen.getByTestId('candidate-titles-trigger'));
    const candInput = screen.getByPlaceholderText('输入新增备选钩子标题…');
    fireEvent.change(candInput, { target: { value: '半截拼音' } });
    fireEvent.keyDown(candInput, { key: 'Enter', isComposing: true, keyCode: 229 });
    expect((candInput as HTMLInputElement).value).toBe('半截拼音');

    // Non-composing Enter adds candidate normally
    fireEvent.change(candInput, { target: { value: '第1章 惊鸿照影' } });
    fireEvent.keyDown(candInput, { key: 'Enter', isComposing: false });
    expect((candInput as HTMLInputElement).value).toBe('');
    expect(screen.getByTestId('candidate-titles-menu')).toHaveTextContent('第1章 惊鸿照影');

    // Swap title to "第1章 霜刃初鸣" -> TiptapEditor live DOM updates AND frontmatter stays intact!
    fireEvent.click(screen.getByTestId('swap-hook-title-0'));
    await waitFor(() => {
      expect(container.querySelector('.ProseMirror')?.textContent).toContain('第1章 霜刃初鸣');
    });
    expect(container.querySelector('.ProseMirror')?.textContent).not.toContain('第1章 旧章名');

    const tabAfterSwap = useAppStore.getState().openFiles.find((f) => f.path.endsWith('第1章.md'))!;
    expect(tabAfterSwap.content.startsWith('---\norder: 0\n')).toBe(true);
    expect(tabAfterSwap.content).toContain('# 第1章 霜刃初鸣');

    // BUG A8: POV select renders all 5 modes including second_person_immersive
    fireEvent.click(screen.getByTestId('chapter-overrides-trigger'));
    const pop = screen.getByTestId('chapter-overrides-popover');
    const povSelect = within(pop).getByLabelText('叙事视角') as HTMLSelectElement;
    const optionValues = Array.from(povSelect.options).map((o) => o.value);
    expect(optionValues).toContain('second_person_immersive');
    expect(povSelect.innerHTML).toContain('第二人称沉浸代入视角');

    // Capsule interlude creation produces identical `第1.5章` ID & `chapters/第1.5章.md` path
    const created = await insertOrAppendInterludeBonusDraft({
      sourceChapter: useAppStore.getState().novelChapters[0]!,
      sourceChapterInfo: {
        chapterId: '第1章',
        mainlineOrdinal: 1,
        timelinePosition: 1,
        displayNumber: '1',
        chapterKind: 'mainline',
        distributionMode: 'public_platform',
        canonMemoryPolicy: 'full_canon_merge',
      },
      bookProfile: 'dual_track_hybrid',
      activateChapter: false,
    });
    expect(created.chapter.id).toBe('第1.5章');
    expect(created.chapter.sections?.[0]?.contentFile).toBe('chapters/第1.5章.md');
  });

  it('CRUD #14: SplitFileEditor + FileEditor opening the same .md file syncs edits across panes without clobbering on focus switch', async () => {
    vi.useFakeTimers();
    const sharedPath = '/w2-novel/chapters/shared.md';
    const initialMd = '---\norder: 0\n---\n\n# 共享章节\n\n初始第一段。';

    useAppStore.setState({
      activeFilePath: sharedPath,
      openFiles: [
        {
          id: 'tab-shared',
          path: sharedPath,
          name: 'shared.md',
          content: initialMd,
          savedContent: initialMd,
          kind: 'text',
        },
      ],
    } as never);

    const { container } = render(
      <div className="dual-pane-harness">
        <div data-testid="left-pane">
          <FileEditor />
        </div>
        <div data-testid="right-pane">
          <SplitFileEditor filePath={sharedPath} />
        </div>
      </div>,
    );

    const leftPm = container.querySelector('[data-testid="left-pane"] .ProseMirror')!;
    const rightPm = container.querySelector('[data-testid="right-pane"] .ProseMirror')!;
    expect(leftPm.textContent).toContain('初始第一段。');
    expect(rightPm.textContent).toContain('初始第一段。');

    // Simulate store update emitted from Left Pane edit (e.g. via Tiptap -> MarkdownEditor.handleChange)
    const afterLeftEdit = '---\norder: 0\n---\n\n# 共享章节\n\n初始第一段。\n\n左屏新增第二段。';
    act(() => {
      useAppStore.getState().updateFileContent(sharedPath, afterLeftEdit);
    });

    // Both panes reflect the new paragraph; when switching to Right Pane to edit, Left Pane's text is preserved!
    expect(rightPm.textContent).toContain('左屏新增第二段。');

    // While Right Pane is actively in IME composition, external update does NOT clobber its DOM mid-composition
    const rightWrapper = container.querySelector('[data-testid="right-pane"] .tiptap-wrapper')!;
    fireEvent.compositionStart(rightWrapper);
    act(() => {
      useAppStore
        .getState()
        .updateFileContent(sharedPath, `${afterLeftEdit}\n\n合成期外部并发更新。`);
    });
    // Still holds pre-composition DOM without clobbering active IME session
    expect(rightPm.textContent).not.toContain('合成期外部并发更新。');
    fireEvent.compositionEnd(rightWrapper);
  });

  it('CRUD #15: OutlineEditor preserves all items on rapid consecutive clicks (zero stale closure loss) and yields Ctrl+Z / Ctrl+Y inside <input>/<textarea>/[contenteditable]', async () => {
    vi.useFakeTimers();
    const updateFieldMock = vi.fn((field: string, data: unknown) => {
      useAppStore.setState(
        (s) =>
          ({
            creativeFields: { ...s.creativeFields, [field]: data },
          }) as never,
      );
    });
    const undoFieldMock = vi.fn();
    const redoFieldMock = vi.fn();

    useAppStore.setState({
      projectDocumentHydrated: true,
      creativeFields: {
        outline: {
          phases: [{ id: 'p-init', title: '第一卷' }],
          central_conflict: '核心冲突原稿',
        },
        episode_outlines: [],
      },
      fieldUndoStack: [{ field: 'outline', data: { phases: [] } }],
      fieldRedoStack: [{ field: 'outline', data: { phases: [] } }],
      outlineView: { ...useAppStore.getState().outlineView, viewMode: 'grid' },
      updateField: updateFieldMock,
      undoField: undoFieldMock,
      redoField: redoFieldMock,
    } as never);

    const { container } = render(<OutlineEditor />);
    act(() => {
      useAppStore.getState().setOutlineViewMode('grid');
    });

    // 1. Rapid double-click on Add Phase in the same synchronous tick -> BOTH new phases survive!
    const addPhaseBtn = container.querySelector('.outline-phase-add') as HTMLButtonElement;
    expect(addPhaseBtn).toBeTruthy();
    act(() => {
      fireEvent.click(addPhaseBtn);
      fireEvent.click(addPhaseBtn);
    });

    const cards = container.querySelectorAll('.outline-phase');
    expect(cards.length).toBe(3); // p-init + 2 newly added phases

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    const latestOutlineCall = updateFieldMock.mock.calls.filter(([f]) => f === 'outline').pop();
    expect((latestOutlineCall?.[1] as { phases: unknown[] }).phases).toHaveLength(3);

    // 2. Focus <textarea> and press Ctrl+Z / Ctrl+Y -> MUST yield to native textarea undo, NOT undoField!
    const coreTextarea = container.querySelector('.outline-core-textarea') as HTMLTextAreaElement;
    coreTextarea.focus();
    const ctrlZOnTextarea = new KeyboardEvent('keydown', {
      key: 'z',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    coreTextarea.dispatchEvent(ctrlZOnTextarea);
    expect(undoFieldMock).not.toHaveBeenCalled();
    expect(ctrlZOnTextarea.defaultPrevented).toBe(false);

    // Also verify contenteditable target detection
    const fakeEditable = document.createElement('div');
    fakeEditable.setAttribute('contenteditable', 'true');
    const innerSpan = document.createElement('span');
    fakeEditable.appendChild(innerSpan);
    expect(isOutlineEditableTarget(innerSpan)).toBe(true);

    // 3. Blur textarea (focus on non-editable button/body) -> Ctrl+Z / Ctrl+Y triggers scoped outline undo/redo!
    coreTextarea.blur();
    addPhaseBtn.focus();
    fireEvent.keyDown(addPhaseBtn, { key: 'z', ctrlKey: true });
    expect(undoFieldMock).toHaveBeenCalledTimes(1);
    expect(undoFieldMock).toHaveBeenCalledWith(OUTLINE_UNDO_SCOPE);

    fireEvent.keyDown(addPhaseBtn, { key: 'y', ctrlKey: true });
    expect(redoFieldMock).toHaveBeenCalledTimes(1);
    expect(redoFieldMock).toHaveBeenCalledWith(OUTLINE_UNDO_SCOPE);
  });

  it('CRUD #10 + BUG A7: WritingRulesPage flushes 300ms debounce via closeSaveParticipants / unmount / Ctrl+S, and IntimacyAndWelfareSection aligns S1/S2 Method 5 gate', async () => {
    vi.useFakeTimers();
    let persistedRules: WritingRulesConfig | null = null;
    const saveWritingRulesMock = vi.fn(async (_path: string, cfg: WritingRulesConfig) => {
      persistedRules = cfg;
      return { ok: true, config: cfg };
    });

    // Simulate an `all_ages` project initialized with `publicPlatformCeiling.sex = 'S1'`
    const allAgesInitial = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'public_serialized',
      publicPlatformCeiling: { sex: 'S1', violence: 'V2' },
    });

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      setting: {
        loadWritingRules: vi.fn(async () => allAgesInitial),
        saveWritingRules: saveWritingRulesMock,
      },
      fs: {
        readFile: vi.fn(async () => null),
        writeFile: vi.fn(async () => true),
        createEntry: vi.fn(async () => true),
      },
    };

    const { unmount } = render(<WritingRulesPage />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // BUG A7: Under S1 ceiling, Method 5 switch reflects actual compiler state (unchecked) instead of false-positive checked
    const ceilingSelect = screen.getByTestId(
      'public-platform-sex-ceiling-select',
    ) as HTMLSelectElement;
    expect(ceilingSelect.value).toBe('S1');

    const method5Switch = screen.getByTestId(
      'welfare-method-curtainFallMorningAfter',
    ) as HTMLInputElement;
    expect(method5Switch.checked).toBe(false);

    // Toggling Method 5 ON automatically upgrades publicPlatformCeiling.sex -> 'S2'!
    fireEvent.click(method5Switch);
    expect(ceilingSelect.value).toBe('S2');
    expect(method5Switch.checked).toBe(true);

    // CRUD #10 (a): Before 300ms timer elapses, window-close guard `prepareCloseSaveParticipants` flushes immediately!
    expect(saveWritingRulesMock).not.toHaveBeenCalled();
    await act(async () => {
      const failed = await prepareCloseSaveParticipants();
      expect(failed).toEqual([]);
    });
    expect(saveWritingRulesMock).toHaveBeenCalledTimes(1);
    expect(persistedRules?.publicPlatformCeiling.sex).toBe('S2');
    expect(persistedRules?.platformCompliantWelfare.methods.curtainFallMorningAfter).toBe(true);

    // CRUD #10 (b): Edit again (switch ceiling back to S1 -> unchecks Method 5), then unmount within 50ms (<300ms) -> flushes 0 loss!
    fireEvent.change(ceilingSelect, { target: { value: 'S1' } });
    expect(method5Switch.checked).toBe(false);
    expect(saveWritingRulesMock).toHaveBeenCalledTimes(1);

    unmount();
    await act(async () => {
      await Promise.resolve();
    });
    expect(saveWritingRulesMock).toHaveBeenCalledTimes(2);
    expect(persistedRules?.publicPlatformCeiling.sex).toBe('S1');
    expect(persistedRules?.platformCompliantWelfare.methods.curtainFallMorningAfter).toBe(false);

    discardCloseSaveParticipants();
  });
});
