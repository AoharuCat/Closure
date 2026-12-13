import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import {
  createDefaultWritingRulesConfig,
  type AuditRescueResult,
  type ChapterDerivationStatusEntry,
  type LintFullReport,
  type RevisionIntent,
} from '@closure/shared-contracts';
import { TiptapEditor } from '../src/features/editor/TiptapEditor';
import { BubbleToolbar } from '../src/features/editor/file-editor/BubbleToolbar';
import { LintPanel } from '../src/features/bottom-panel/LintPanel';
import {
  AuditRescueDrawer,
  rebaseAuditRescueAfterSingleApply,
} from '../src/features/writing/AuditRescueDrawer';
import { WritingPage } from '../src/features/writing/WritingPage';
import { WritingPausedRun } from '../src/features/writing/WritingPausedRun';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { registerEditorContentFlush } from '../src/shared/store/editorContentFlush';
import { useToastStore } from '../src/shared/store/toastStore';
import type { ChainRunState } from '../src/shared/store/chainStreamBuffer';
import type { ChapterAlignedReferenceResult } from '../src/features/writing/referenceDrawer/useChapterAlignedReference';

function makeEmptyReference(
  chapterInfo: ChapterAlignedReferenceResult['chapterInfo'] = null,
): ChapterAlignedReferenceResult {
  const writingRules = createDefaultWritingRulesConfig();
  return {
    hasActiveChapter: true,
    chapterInfo,
    horizonMode: 'pre_chapter_baseline',
    setHorizonMode: vi.fn(),
    maxChapterOrdinal: 12,
    maxTimelinePosition: 12,
    dualTrackSanitizedActive: true,
    fullCanonMergeActive: false,
    inSceneCount: 0,
    alignedCharacters: [],
    alignedRelationships: [],
    activeSuppressions: [],
    alignedPropsAndLocations: [],
    pendingPromises: [],
    activeGuardrails: [],
    writingRules,
    chapterOverrides: {},
    pinnedCardIds: [],
    pinnedPromiseIds: [],
    effectiveRulesSummary: {
      bookDistributionProfile: writingRules.bookDistributionProfile,
      povMode: writingRules.cameraDiscipline.pov.mode,
      cameraDistance: writingRules.cameraDiscipline.pov.cameraDistance,
      eventSpeed: writingRules.cameraDiscipline.pacing.eventSpeed,
      expansion: writingRules.cameraDiscipline.pacing.expansion,
      endingDiscipline: writingRules.cameraDiscipline.pacing.endingDiscipline,
      fiveStageStyle: writingRules.fiveStageStyle,
      hasChapterOverrides: false,
      overrideCount: 0,
    },
    updateChapterOverrides: vi.fn(async () => undefined),
    togglePinnedCard: vi.fn(async () => undefined),
    togglePinnedPromise: vi.fn(async () => undefined),
    reloadWritingRules: vi.fn(async () => undefined),
  };
}

describe('Wave 4 UI Editor, Lint Flush, AuditRescue Rebase/Bonus & Derivation Re-Extract Fixes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    useToastStore.setState({ toasts: [] });
    useAppStore.getState().clearManuscriptInspection();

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
        createEntry: vi.fn(async () => true),
        readDirectory: vi.fn(async () => []),
      },
      setting: { syncField: vi.fn(async () => undefined) },
      project: { syncChaptersMeta: vi.fn(async () => ({ ok: true })) },
      chapter: {
        chapterDerivationStatus: vi.fn(async () => ({
          chapters: [] as ChapterDerivationStatusEntry[],
        })),
        reExtractChapter: vi.fn(async () => ({ ok: true })),
        compileRevisionIntent: vi.fn(async () => ({ intent: null })),
        resumeChapterChain: vi.fn(async () => ({
          status: 'completed',
          runId: 'r1',
          completedNodes: [],
          artifacts: [],
          errors: [],
        })),
      },
      models: { generateText: vi.fn(async () => ({ text: '' })) },
      agent: { getAgentSession: vi.fn(async () => null) },
      lint: {
        lintScanFull: vi.fn(async () => null),
        lintClassify: vi.fn(async () => null),
        lintApplyFix: vi.fn(async () => ({ ok: true, results: [] })),
        lintModelProbe: vi.fn(async () => null),
      },
    };

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: 'proj-w4-ui',
        name: 'W4 测试作品',
        path: '/w4-novel',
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
      chapterDerivationByChapter: {},
      chapterReExtracting: {},
      pausedReviewBySession: {},
      reviewResumingBySession: {},
      reviewSelectionBySession: {},
      compiledIntentBySession: {},
      intentCompilingBySession: {},
      intentCompileErrorBySession: {},
      chainRunBySession: {},
      chainTimelineBySession: {},
      chainRunAnchorByProject: {},
      writingChapterId: null,
      writingView: 'manuscript',
    } as never);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  // ── P0-5a: TiptapEditor !hasSelection aiContinue & BubbleToolbar inline AI Diff preview ──

  it('P0-5a: enables aiContinue when !hasSelection (context menu & toolbar) and applies/rejects inline continuation preview', async () => {
    const bridge = window.closureDesktop as unknown as { generateText: ReturnType<typeof vi.fn> };
    bridge.models.generateText.mockResolvedValueOnce({ text: '雨丝斜织在石阶上，远巷灯火微颤。' });

    let latest = '夜色压低了屋檐。';
    const onChange = vi.fn((val: string) => {
      latest = val;
    });

    const { container } = render(
      <TiptapEditor
        content={latest}
        format="markdown"
        editable={true}
        bubbleMenu={true}
        onChange={onChange}
      />,
    );

    const continueBtn = await screen.findByTestId('tiptap-ai-continue-btn');
    expect(continueBtn).toBeEnabled();

    // Right-click with no selection: aiContinue context item MUST be enabled
    const wrapper = container.querySelector('.tiptap-wrapper')!;
    fireEvent.contextMenu(wrapper, { clientX: 20, clientY: 20 });
    const ctxAiContinue = await screen.findByRole('menuitem', { name: /AI 续写/ });
    expect(ctxAiContinue).not.toHaveAttribute('aria-disabled', 'true');
    const ctxAiRewrite = await screen.findByRole('menuitem', { name: /AI 改写/ });
    expect(ctxAiRewrite).toHaveAttribute('aria-disabled', 'true');
    fireEvent.keyDown(ctxAiContinue, { key: 'Escape' });

    // Trigger continuation via toolbar button -> renders ready preview bar
    await act(async () => {
      fireEvent.click(continueBtn);
    });

    await waitFor(() => {
      expect(screen.getByTestId('inline-ai-preview')).toHaveAttribute(
        'data-inline-ai-status',
        'ready',
      );
    });
    expect(bridge.models.generateText).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('inline-ai-preview-diff')).toHaveTextContent(
      '雨丝斜织在石阶上，远巷灯火微颤。',
    );

    // Accept applies continuation to document and preserves original prefix
    await act(async () => {
      fireEvent.click(screen.getByTestId('inline-ai-accept-btn'));
    });
    expect(screen.queryByTestId('inline-ai-preview')).toBeNull();
    expect(latest).toContain('夜色压低了屋檐。');
    expect(latest).toContain('雨丝斜织在石阶上，远巷灯火微颤。');

    // Reject path preserves untouched buffer
    bridge.models.generateText.mockResolvedValueOnce({ text: '这段应该被拒绝撤回。' });
    const beforeReject = latest;
    await act(async () => {
      fireEvent.click(screen.getByTestId('tiptap-ai-continue-btn'));
    });
    await waitFor(() => {
      expect(screen.getByTestId('inline-ai-accept-btn')).toBeInTheDocument();
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('inline-ai-reject-btn'));
    });
    expect(screen.queryByTestId('inline-ai-preview')).toBeNull();
    expect(latest).toBe(beforeReject);
    expect(latest).not.toContain('这段应该被拒绝撤回');
  });

  it('P0-5b: BubbleToolbar inline AI quick actions & custom instruction show word diff preview without clobbering surrounding unsaved text', async () => {
    const onInlineAi = vi.fn();
    let capturedEditor: Editor | null = null;

    function BubbleHost() {
      const editor = useEditor({
        extensions: [StarterKit],
        content: '<p>保留开头段落。陈旧句子需要改写。保留结尾段落。</p>',
      });
      capturedEditor = editor;
      if (!editor) return null;
      return (
        <div>
          <BubbleToolbar editor={editor} onInlineAi={onInlineAi} />
          <EditorContent editor={editor} />
        </div>
      );
    }

    render(<BubbleHost />);
    await waitFor(() => expect(capturedEditor).not.toBeNull());

    // Select '陈旧句子需要改写。' via real ProseMirror selection transaction
    await act(async () => {
      capturedEditor!.commands.focus();
      capturedEditor!.commands.setTextSelection({ from: 8, to: 17 });
      await new Promise((r) => setTimeout(r, 40));
    });

    const rewriteBtn = await screen.findByTestId('bubble-ai-rewrite');
    const expandBtn = screen.getByTestId('bubble-ai-expand');
    const polishBtn = screen.getByTestId('bubble-ai-polish');
    expect(rewriteBtn).toBeEnabled();
    expect(expandBtn).toBeEnabled();
    expect(polishBtn).toBeEnabled();

    fireEvent.mouseDown(rewriteBtn);
    fireEvent.mouseDown(expandBtn);
    fireEvent.mouseDown(polishBtn);
    expect(onInlineAi).toHaveBeenNthCalledWith(
      1,
      'rewrite',
      { text: '陈旧句子需要改写。', from: 8, to: 17 },
      undefined,
    );
    expect(onInlineAi).toHaveBeenNthCalledWith(
      2,
      'expand',
      { text: '陈旧句子需要改写。', from: 8, to: 17 },
      undefined,
    );
    expect(onInlineAi).toHaveBeenNthCalledWith(
      3,
      'polish',
      { text: '陈旧句子需要改写。', from: 8, to: 17 },
      undefined,
    );

    // Custom instruction with IME guard
    fireEvent.mouseDown(screen.getByTestId('bubble-ai-custom-toggle'));
    const customInput = await screen.findByTestId('bubble-ai-custom-input');
    fireEvent.change(customInput, { target: { value: '改得更有金石质感' } });
    fireEvent.keyDown(customInput, { key: 'Enter', isComposing: true, keyCode: 229 });
    expect(onInlineAi).toHaveBeenCalledTimes(3);

    fireEvent.keyDown(customInput, { key: 'Enter', isComposing: false, keyCode: 13 });
    expect(onInlineAi).toHaveBeenNthCalledWith(
      4,
      'custom',
      { text: '陈旧句子需要改写。', from: 8, to: 17 },
      '改得更有金石质感',
    );
    cleanup();

    // End-to-end TiptapEditor inline word diff preview bar (selected text -> replace without clobbering surrounding unsaved text)
    const bridge = window.closureDesktop as unknown as { generateText: ReturnType<typeof vi.fn> };
    bridge.models.generateText.mockResolvedValueOnce({ text: '寒霜凝在剑脊之上' });

    let latest = '保留开头段落。陈旧句子需要改写。保留结尾段落。';
    const onChange = vi.fn((val: string) => {
      latest = val;
    });

    const { container } = render(
      <TiptapEditor
        content={latest}
        format="markdown"
        editable={true}
        bubbleMenu={true}
        onChange={onChange}
      />,
    );

    const prose = container.querySelector('.ProseMirror') as HTMLElement;
    await act(async () => {
      prose.focus();
      const textNode = prose.querySelector('p')?.firstChild;
      expect(textNode).toBeTruthy();
      const domSel = window.getSelection()!;
      domSel.removeAllRanges();
      const range = document.createRange();
      range.setStart(textNode!, 7);
      range.setEnd(textNode!, 16);
      domSel.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      await new Promise((r) => setTimeout(r, 40));
    });

    // Trigger inline AI via BubbleToolbar if Floating UI popped, else context menu AI rewrite
    const tiptapBubbleRewrite = screen.queryByTestId('bubble-ai-rewrite');
    if (tiptapBubbleRewrite) {
      await act(async () => {
        fireEvent.mouseDown(tiptapBubbleRewrite);
      });
    } else {
      const wrapper = container.querySelector('.tiptap-wrapper')!;
      fireEvent.contextMenu(wrapper, { clientX: 20, clientY: 20 });
      const ctxRewrite = await screen.findByRole('menuitem', { name: 'AI 改写' });
      expect(ctxRewrite).not.toHaveAttribute('aria-disabled', 'true');
      await act(async () => {
        fireEvent.click(ctxRewrite);
      });
    }

    await waitFor(() => {
      expect(screen.getByTestId('inline-ai-preview')).toHaveAttribute(
        'data-inline-ai-status',
        'ready',
      );
    });
    const diffBox = screen.getByTestId('inline-ai-preview-diff');
    expect(
      diffBox.querySelectorAll('del.inline-ai-diff-del, ins.inline-ai-diff-ins').length,
    ).toBeGreaterThan(0);

    await act(async () => {
      fireEvent.click(screen.getByTestId('inline-ai-accept-btn'));
    });

    expect(latest).toContain('保留开头段落。');
    expect(latest).toContain('寒霜凝在剑脊之上');
    expect(latest).toContain('保留结尾段落。');
    expect(latest).not.toContain('陈旧句子需要改写');
  });

  // ── P0-5 Path ①: chapterReviewSlice compileIntent -> scope.anchor -> confirmRedoWithIntent ──

  it('P0-5c: WritingPausedRun compiles selection into intent.scope.anchor, retains B1 state on busy refusal, and clears on completed confirmRedoWithIntent', async () => {
    const sessionId = 's-review-b1';
    const run: ChainRunState = {
      sessionId,
      runId: 'run-b1',
      status: 'paused',
      completedNodes: ['draft-writer'],
      currentNodeId: null,
      errorNodeId: null,
      streamNodeId: null,
      streamRole: null,
      streamPhase: null,
      streamText: '',
      streaming: false,
      updatedAt: 1,
    };
    const draftContent = '第一段保留。\n\n这段对话显得太拖沓了。\n\n尾段保留。';
    const compiled: RevisionIntent = {
      change: { summary: '压缩这段对话节奏' },
      lockedItems: [{ field: '人物语气', authority: 'hard', evidence: '别改人物语气' }],
      rationale: { source: 'user-directive', note: '用户选区指令' },
      provenance: { rawUserInstruction: '压缩节奏，别改人物语气', compilerNote: 'LLM 理解' },
      scope: {
        chapterId: 'ch-1',
        anchor: {
          quote: '这段对话显得太拖沓了。',
          prefix: '第一段保留。\n\n',
          suffix: '\n\n尾段保留。',
          rangeHint: { start: 8, end: 19 },
        },
      },
    };

    const bridge = window.closureDesktop as unknown as {
      getAgentSession: ReturnType<typeof vi.fn>;
      compileRevisionIntent: ReturnType<typeof vi.fn>;
      resumeChapterChain: ReturnType<typeof vi.fn>;
    };
    bridge.agent.getAgentSession.mockResolvedValue({
      id: sessionId,
      projectPath: '/w4-novel',
      sessionRole: 'primary',
      messages: [],
      currentChapterReview: {
        projectPath: '/w4-novel',
        sessionId,
        runId: 'run-b1',
        chapterId: 'ch-1',
        revision: 1,
        snapshotHash: 'a'.repeat(64),
        at: 1,
        summary: { runId: 'run-b1', pausedStage: 'draft', draftContent },
      },
    });
    bridge.chapter.compileRevisionIntent.mockResolvedValueOnce({ intent: compiled });

    useAppStore.setState({
      agentSessionId: sessionId,
      chainRunBySession: { [sessionId]: run },
      reviewSelectionBySession: {
        [sessionId]: { text: '这段对话显得太拖沓了。', from: 10, to: 21 },
      },
    } as never);

    render(<WritingPausedRun sessionId={sessionId} run={run} />);

    const input = await screen.findByTestId('writing-paused-intent-input');
    fireEvent.change(input, { target: { value: '压缩节奏，别改人物语气' } });
    // IME Enter ignored
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true, keyCode: 229 });
    expect(bridge.chapter.compileRevisionIntent).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByTestId('writing-paused-compile-intent-btn'));
    });

    expect(bridge.chapter.compileRevisionIntent).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: '/w4-novel',
        sessionId,
        selectedPassage: '这段对话显得太拖沓了。',
        userInstruction: '压缩节奏，别改人物语气',
      }),
    );
    const card = await screen.findByTestId('writing-paused-intent-card');
    expect(card).toHaveTextContent('压缩这段对话节奏');
    expect(card).toHaveTextContent('人物语气');

    // Busy refusal retains compiledIntent & selection so user can retry
    bridge.chapter.resumeChapterChain.mockResolvedValueOnce({
      status: 'error',
      runId: 'run-b1',
      completedNodes: [],
      artifacts: [],
      errors: ['project_run_active|heldBy=other-session|/w4-novel'],
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('writing-paused-confirm-redo-btn'));
    });
    expect(useAppStore.getState().compiledIntentBySession[sessionId]).toEqual(compiled);
    expect(useAppStore.getState().reviewSelectionBySession[sessionId]).toBeDefined();

    // Completed consume sends intent.scope.anchor and clears B1 state
    bridge.chapter.resumeChapterChain.mockResolvedValueOnce({
      status: 'completed',
      runId: 'run-b1',
      completedNodes: ['draft-writer'],
      artifacts: [],
      errors: [],
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('writing-paused-confirm-redo-btn'));
    });
    expect(bridge.chapter.resumeChapterChain).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'redo',
        revisionIntent: expect.objectContaining({
          scope: expect.objectContaining({
            anchor: expect.objectContaining({ quote: '这段对话显得太拖沓了。' }),
          }),
        }),
      }),
    );
    expect(useAppStore.getState().compiledIntentBySession[sessionId]).toBeUndefined();
    expect(useAppStore.getState().reviewSelectionBySession[sessionId]).toBeUndefined();
  });

  // ── P0-6: lintSlice pre-fix flush race & mid-flight typing reconciliation ──

  it('P0-6: lintSlice flushes mounted editors + saves dirty buffer before lintApplyFix, aborts on flush failure, and reconciles instead of overwriting mid-flight typing', async () => {
    const filePath = '/w4-novel/chapters/ch-1.md';
    const bridge = window.closureDesktop as unknown as {
      writeFile: ReturnType<typeof vi.fn>;
      readFile: ReturnType<typeof vi.fn>;
      lintApplyFix: ReturnType<typeof vi.fn>;
      lintScanFull: ReturnType<typeof vi.fn>;
    };

    const callOrder: string[] = [];
    let pendingText = '旧正文 + 用户刚敲的新句子';
    const unregisterFlush = registerEditorContentFlush(() => {
      callOrder.push('flush-editor');
      useAppStore.getState().updateFileContent(filePath, pendingText);
    });

    bridge.fs.writeFile.mockImplementation(async () => {
      callOrder.push('write-file');
      return true;
    });

    useAppStore.setState({
      openFiles: [
        {
          id: 'f1',
          path: filePath,
          name: 'ch-1.md',
          content: '旧正文',
          savedContent: '旧正文',
          kind: 'text',
        },
      ],
      lintSelectedChapterIds: ['ch-1'],
      lintFixPatches: [
        {
          chapterId: 'ch-1',
          filePath,
          replacements: [{ original: '旧正文', replacement: '修复后正文' }],
        },
      ],
    } as never);

    // 1. Mid-flight typing during lintApplyFix must NOT invoke reloadFile and wipe typing
    bridge.lint.lintApplyFix.mockImplementationOnce(async () => {
      callOrder.push('lint-apply-fix');
      pendingText = '修复后正文 + 用户在途继续敲出的文字';
      return { ok: true, results: [{ chapterId: 'ch-1', filePath, written: true }] };
    });
    bridge.fs.readFile.mockResolvedValueOnce('修复后正文 + 用户刚敲的新句子');
    bridge.lint.lintScanFull.mockResolvedValueOnce(null);

    try {
      await useAppStore.getState().runLintApplyFix();
      const firstFlushIdx = callOrder.indexOf('flush-editor');
      const writeIdx = callOrder.indexOf('write-file');
      const applyIdx = callOrder.indexOf('lint-apply-fix');
      expect(firstFlushIdx).toBeGreaterThanOrEqual(0);
      expect(writeIdx).toBeGreaterThan(firstFlushIdx);
      expect(applyIdx).toBeGreaterThan(writeIdx);
      const tab = useAppStore.getState().openFiles.find((f) => f.path === filePath)!;
      expect(tab.content).toContain('用户在途继续敲出的文字');
    } finally {
      unregisterFlush();
    }

    // 2. If save fails before lintApplyFix, abort before calling lintApplyFix
    bridge.lint.lintApplyFix.mockClear();
    bridge.fs.writeFile.mockResolvedValueOnce(false);
    useAppStore.setState({
      openFiles: [
        {
          id: 'f1',
          path: filePath,
          name: 'ch-1.md',
          content: '未落盘本地修改',
          savedContent: '旧正文',
          kind: 'text',
        },
      ],
      lintSelectedChapterIds: ['ch-1'],
      lintFixPatches: [
        {
          chapterId: 'ch-1',
          filePath,
          replacements: [{ original: '旧正文', replacement: '不应覆盖' }],
        },
      ],
    } as never);

    await useAppStore.getState().runLintApplyFix();
    expect(bridge.lint.lintApplyFix).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts.some((t) => t.level === 'error')).toBe(true);

    // 3. Single-patch fix helper also flushes & saves dirty content before lintApplyFix
    bridge.lint.lintApplyFix.mockClear();
    bridge.fs.writeFile.mockResolvedValueOnce(true);
    bridge.lint.lintApplyFix.mockResolvedValueOnce({
      ok: true,
      results: [{ chapterId: 'ch-1', filePath, written: true }],
    });
    bridge.fs.readFile.mockResolvedValueOnce('单条修复后盘面正文');
    bridge.lint.lintScanFull.mockResolvedValueOnce(null);

    const singleOk = await useAppStore.getState().runLintSinglePatchFix({
      chapterId: 'ch-1',
      filePath,
      replacements: [{ original: '未落盘本地修改', replacement: '单条修复后盘面正文' }],
    });
    expect(singleOk).toBe(true);
    expect(bridge.fs.writeFile).toHaveBeenCalledWith(filePath, '未落盘本地修改', '旧正文');
    expect(bridge.lint.lintApplyFix).toHaveBeenCalledTimes(1);
  });

  // ── P0-7: AuditRescueDrawer single-anchor offset rebase, rescan, .closure/snapshots/pre_audit_uncut/, and 12.5 jump ──

  it('P0-7: rebases downstream anchor offsets sequentially without drift, reads .closure/snapshots/pre_audit_uncut/, and transfers/jumps to 12.5 bonus', async () => {
    const firstRisk = '衣衫尽褪之间两人滚烫紧贴。';
    const secondRisk = '微弱喘息间掌心触到对方赤裸肩头。';
    const manuscript = `前文安全保留。${firstRisk}中间桥梁保留。${secondRisk}结尾安全保留。`;
    const chapter = {
      id: 'ch-12',
      title: '第12章 风雨夜',
      sortOrder: 11,
      status: 'draft' as const,
      sections: [{ id: 'ch-12-s1', sortOrder: 0, contentFile: 'chapters/ch-12.md' }],
    };

    // Pure rebase unit check: unequal-length edit on anchor 1 shifts anchor 2 offsets identically
    const initialMock: AuditRescueResult = {
      chapterId: 'ch-12',
      anchors: [
        {
          spanId: 'sp-1',
          startOffset: manuscript.indexOf(firstRisk),
          endOffset: manuscript.indexOf(firstRisk) + firstRisk.length,
          originalText: firstRisk,
          matchedTerms: ['衣衫尽褪'],
        },
        {
          spanId: 'sp-2',
          startOffset: manuscript.indexOf(secondRisk),
          endOffset: manuscript.indexOf(secondRisk) + secondRisk.length,
          originalText: secondRisk,
          matchedTerms: ['锁骨'],
        },
      ],
      candidates: [
        {
          candidateId: 'c1',
          spanId: 'sp-1',
          strategy: 'imagery_metaphor',
          replacementText: '风起檐角时彼此呼吸交错微沉。',
          lengthRatio: 1,
          redlineHitsAfter: 0,
        },
        {
          candidateId: 'c2',
          spanId: 'sp-2',
          strategy: 'safe_zone_displacement',
          replacementText: '微凉的指节隔着衣襟轻轻收拢。',
          lengthRatio: 1,
          redlineHitsAfter: 0,
        },
      ],
      preAuditUncutSnapshotSaved: false,
    };
    const nextAfterFirst =
      manuscript.slice(0, initialMock.anchors[0]!.startOffset) +
      '微光漫过窗纸。' + // shorter replacement!
      manuscript.slice(initialMock.anchors[0]!.endOffset);
    const rebased = rebaseAuditRescueAfterSingleApply(
      initialMock,
      'sp-1',
      '微光漫过窗纸。',
      nextAfterFirst,
    );
    expect(rebased).not.toBeNull();
    expect(rebased!.anchors).toHaveLength(1);
    const shiftedAnchor = rebased!.anchors[0]!;
    expect(nextAfterFirst.slice(shiftedAnchor.startOffset, shiftedAnchor.endOffset)).toBe(
      secondRisk,
    );

    // Component integration: multi-anchor sequential single-apply + disk snapshot read + 12.5 transfer & jump
    const ch12Path = '/w4-novel/chapters/ch-12.md';
    const bridge = window.closureDesktop as unknown as {
      readDirectory: ReturnType<typeof vi.fn>;
      readFile: ReturnType<typeof vi.fn>;
    };
    bridge.fs.readDirectory.mockImplementation(async (dir: string) => {
      if (dir.endsWith('/.closure/snapshots/pre_audit_uncut')) {
        return [
          {
            name: 'ch-12-2026-11-17T01-00-00-000Z.md',
            path: `${dir}/ch-12-2026-11-17T01-00-00-000Z.md`,
            isDir: false,
          },
          {
            name: 'ch-12-2026-11-17T02-00-00-000Z.md',
            path: `${dir}/ch-12-2026-11-17T02-00-00-000Z.md`,
            isDir: false,
          },
        ];
      }
      return [];
    });
    bridge.fs.readFile.mockImplementation(async (p: string) => {
      if (p.endsWith('ch-12-2026-11-17T02-00-00-000Z.md')) return manuscript;
      return null;
    });

    useAppStore.setState({
      novelChapters: [chapter],
      writingChapterId: 'ch-12',
      openFiles: [
        {
          id: 'ch12-tab',
          path: ch12Path,
          name: 'ch-12.md',
          content: manuscript,
          savedContent: manuscript,
          kind: 'text',
        },
      ],
    } as never);

    const onClose = vi.fn();
    render(
      <AuditRescueDrawer
        open={true}
        onClose={onClose}
        chapter={chapter}
        manuscriptPath={ch12Path}
        reference={makeEmptyReference(null)}
      />,
    );

    // Disk snapshot from .closure/snapshots/pre_audit_uncut/ is detected automatically (newest timestamp chosen)
    const snapBanner = await screen.findByTestId('audit-snapshot-banner');
    expect(snapBanner).toHaveTextContent('ch-12-2026-11-17T02-00-00-000Z.md');

    const firstAnchorEl = await screen.findByTestId('audit-anchor-0');
    const secondAnchorEl = await screen.findByTestId('audit-anchor-1');
    expect(firstAnchorEl).toHaveTextContent(firstRisk);
    expect(secondAnchorEl).toHaveTextContent(secondRisk);

    const applyAnchor0 = firstAnchorEl.querySelector(
      '[data-testid^="apply-single-anchor-"]',
    ) as HTMLButtonElement;
    expect(applyAnchor0).toBeTruthy();
    await act(async () => {
      fireEvent.click(applyAnchor0);
    });

    // Anchor #2 remains in DOM cleanly without drift -> click its single apply button!
    const remainingAnchor = await screen.findByTestId('audit-anchor-0');
    expect(remainingAnchor).toHaveTextContent(secondRisk);
    const applyAnchor1 = remainingAnchor.querySelector(
      '[data-testid^="apply-single-anchor-"]',
    ) as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(applyAnchor1);
    });

    // After all anchors replaced, auto-rescan settles on clean state while retaining uncut snapshot footer
    await waitFor(() => {
      expect(screen.getByTestId('audit-clean-state')).toBeInTheDocument();
    });
    const updatedManuscript = useAppStore
      .getState()
      .openFiles.find((f) => f.path === ch12Path)!.content;
    expect(updatedManuscript).toContain('前文安全保留。');
    expect(updatedManuscript).toContain('中间桥梁保留。');
    expect(updatedManuscript).toContain('结尾安全保留。');
    expect(updatedManuscript).not.toContain('衣衫尽褪');

    // Transfer loaded uncut snapshot to 12.5 unlocked bonus even when reference.chapterInfo was null & anchors=0, then jump
    const transferBtn = screen.getByTestId('save-uncut-to-bonus-btn');
    await act(async () => {
      fireEvent.click(transferBtn);
    });
    const bonusMeta = useAppStore
      .getState()
      .novelChapters.find(
        (ch) => (ch as { chapterKind?: string }).chapterKind === 'interlude_bonus',
      );
    expect(bonusMeta).toBeDefined();
    expect(
      useAppStore.getState().openFiles.find((f) => f.path.includes(bonusMeta!.id))?.content,
    ).toContain('衣衫尽褪之间两人滚烫紧贴');

    const jumpBtn = await screen.findByTestId('jump-to-bonus-btn');
    await act(async () => {
      fireEvent.click(jumpBtn);
    });
    expect(useAppStore.getState().writingChapterId).toBe(bonusMeta!.id);
    expect(onClose).toHaveBeenCalled();
  });

  // ── P0-3: WritingPage "记忆待同步 · 重新提取" button, refresh triggers & busy guard ──

  it('P0-3: WritingPage refreshes derivation on open/switch/save/chapter:changed and exposes re-extract button with save-before-extract & busy guard', async () => {
    const ch1 = {
      id: 'ch-1',
      title: '第一章 雨夜',
      sortOrder: 0,
      status: 'draft' as const,
      sections: [{ id: 's1', sortOrder: 0, contentFile: 'chapters/ch-1.md' }],
    };
    const ch2 = {
      id: 'ch-2',
      title: '第二章 破晓',
      sortOrder: 1,
      status: 'draft' as const,
      sections: [{ id: 's2', sortOrder: 0, contentFile: 'chapters/ch-2.md' }],
    };
    const ch1Path = '/w4-novel/chapters/ch-1.md';
    const ch2Path = '/w4-novel/chapters/ch-2.md';

    let ch1Status: ChapterDerivationStatusEntry = {
      chapterId: 'ch-1',
      stale: true,
      synopsisStale: true,
      summaryPresent: true,
    };
    const ch2Status: ChapterDerivationStatusEntry = {
      chapterId: 'ch-2',
      stale: false,
      synopsisStale: false,
      summaryPresent: true,
    };

    const bridge = window.closureDesktop as unknown as {
      chapterDerivationStatus: ReturnType<typeof vi.fn>;
      reExtractChapter: ReturnType<typeof vi.fn>;
      readFile: ReturnType<typeof vi.fn>;
      writeFile: ReturnType<typeof vi.fn>;
    };
    bridge.chapter.chapterDerivationStatus.mockImplementation(async () => ({
      chapters: [ch1Status, ch2Status],
    }));
    bridge.fs.readFile.mockImplementation(async (p: string) => {
      if (p === ch1Path) return '第一章磁盘正文';
      if (p === ch2Path) return '第二章磁盘正文';
      return null;
    });

    let resolveExtract!: (val: { ok: boolean }) => void;
    bridge.chapter.reExtractChapter.mockImplementation(
      () =>
        new Promise((res) => {
          resolveExtract = res;
        }),
    );

    useAppStore.setState({
      novelChapters: [ch1, ch2],
      writingChapterId: 'ch-1',
      openFiles: [
        {
          id: 'tab-1',
          path: ch1Path,
          name: 'ch-1.md',
          content: '第一章未保存改动',
          savedContent: '第一章磁盘正文',
          kind: 'text',
        },
        {
          id: 'tab-2',
          path: ch2Path,
          name: 'ch-2.md',
          content: '第二章磁盘正文',
          savedContent: '第二章磁盘正文',
          kind: 'text',
        },
      ],
    } as never);

    render(<WritingPage />);

    // 1. Mount refreshes derivation & shows header button (NOT inside ChapterRow)
    await waitFor(() => expect(bridge.chapter.chapterDerivationStatus).toHaveBeenCalledTimes(1));
    const reExtractBtn = await screen.findByTestId('writing-reextract-chapter-btn');
    expect(reExtractBtn).toHaveTextContent('记忆待同步 · 重新提取');
    expect(
      document.querySelector(
        '[data-writing-chapter-id="ch-1"] [data-testid="writing-reextract-chapter-btn"]',
      ),
    ).toBeNull();

    // 2. Switching to clean chapter hides button & refreshes derivation
    await act(async () => {
      useAppStore.getState().selectWritingChapter('ch-2');
    });
    await waitFor(() => expect(bridge.chapter.chapterDerivationStatus).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('writing-reextract-chapter-btn')).toBeNull();

    // 3. Switching back + manual savedContent change + chapter:changed event each refresh derivation
    await act(async () => {
      useAppStore.getState().selectWritingChapter('ch-1');
    });
    await waitFor(() => expect(bridge.chapter.chapterDerivationStatus).toHaveBeenCalledTimes(3));

    act(() => {
      useAppStore.setState((s) => ({
        openFiles: s.openFiles.map((f) =>
          f.path === ch1Path ? { ...f, savedContent: '第一章手工保存版' } : f,
        ),
      }));
    });
    await waitFor(() => expect(bridge.chapter.chapterDerivationStatus).toHaveBeenCalledTimes(4));

    act(() => {
      window.dispatchEvent(
        new CustomEvent('closure:tool-event', {
          detail: { type: 'chapter:changed', projectPath: '/w4-novel', chapterId: 'ch-1' },
        }),
      );
    });
    await waitFor(() => expect(bridge.chapter.chapterDerivationStatus).toHaveBeenCalledTimes(5));

    // 4. Clicking re-extract saves dirty chapter first, enters busy disabled state, prevents double invoke, and clears stale button when resolved
    const activeBtn = await screen.findByTestId('writing-reextract-chapter-btn');
    fireEvent.click(activeBtn);
    await waitFor(() => {
      expect(bridge.fs.writeFile).toHaveBeenCalledWith(
        ch1Path,
        '第一章未保存改动',
        '第一章手工保存版',
      );
      expect(bridge.chapter.reExtractChapter).toHaveBeenCalledTimes(1);
    });
    expect(activeBtn).toBeDisabled();
    expect(activeBtn).toHaveAttribute('aria-busy', 'true');
    expect(activeBtn).toHaveTextContent('正在同步记忆');
    fireEvent.click(activeBtn);
    expect(bridge.chapter.reExtractChapter).toHaveBeenCalledTimes(1);

    ch1Status = { chapterId: 'ch-1', stale: false, synopsisStale: false, summaryPresent: true };
    await act(async () => {
      resolveExtract({ ok: true });
    });
    await waitFor(() => {
      expect(screen.queryByTestId('writing-reextract-chapter-btn')).toBeNull();
    });
  });

  // ── P0-6b: LintPanel single-candidate confirmation delegates to runLintSinglePatchFix & hardens fallback ──

  it('P0-6b: LintPanel single-candidate confirm delegates to runLintSinglePatchFix, dispatches closure:flush-pending-edits, protects mid-flight dirty tabs, and toasts { ok: false } errors', async () => {
    const filePath = '/w4-novel/chapters/ch-1.md';
    const bridge = window.closureDesktop as unknown as {
      readFile: ReturnType<typeof vi.fn>;
      writeFile: ReturnType<typeof vi.fn>;
      lintApplyFix: ReturnType<typeof vi.fn>;
      lintScanFull: ReturnType<typeof vi.fn>;
    };

    const bodyRectSpy = vi.spyOn(document.body, 'getBoundingClientRect').mockReturnValue({
      width: 1024,
      height: 768,
      top: 0,
      left: 0,
      bottom: 768,
      right: 1024,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    const offsetParentSpy = vi
      .spyOn(HTMLElement.prototype, 'offsetParent', 'get')
      .mockReturnValue(document.body);

    const flushEventSpy = vi.fn();
    window.addEventListener('closure:flush-pending-edits', flushEventSpy);

    const origRunSingle = useAppStore.getState().runLintSinglePatchFix;
    const origFlushDirty = useAppStore.getState().flushDirty;
    const spyRunSingle = vi.fn(async (patch: Parameters<typeof origRunSingle>[0]) =>
      origRunSingle(patch),
    );
    const spyReload = vi.fn(async () => undefined);
    const runScanSpy = vi.fn(async () => undefined);

    const report: LintFullReport = {
      chapters: [
        {
          chapterId: 'ch-1',
          issues: [
            {
              ruleId: 'slop.involuntarily',
              namespace: 'slop',
              title: '不由得词族',
              level: 'medium',
              review: 'human',
              fixability: 'candidate',
              chapterId: 'ch-1',
              line: 3,
              column: 2,
              endLine: 3,
              endColumn: 5,
              match: '不由得',
              context: { before: '他', current: '不由得', after: '后退一步' },
            },
          ],
          densityIssues: [],
          summary: { total: 1, high: 0, medium: 1, low: 0, visibleChars: 120 },
          upstream: { repo: 'r', commit: 'c', ruleVersion: 'v' },
        },
      ],
      generatedAt: '2026-11-17T00:00:00.000Z',
      stats: { chapters: 1, total: 1, high: 0, medium: 1, low: 0, densityIssues: 0 },
    };

    try {
      useAppStore.setState({
        lintReport: report,
        lintChapterFiles: [{ chapterId: 'ch-1', title: '第一章', filePath }],
        lintSkipped: [],
        lintFixPatches: [],
        lintClassifyResult: null,
        lintModelAvailable: true,
        lintScanning: false,
        lintClassifying: false,
        lintApplying: false,
        lintSeverityFilter: 'all',
        lintSelectedChapterIds: [],
        lintConfirmOpen: false,
        openFiles: [
          {
            id: 'f-lp',
            path: filePath,
            name: 'ch-1.md',
            content: '他不由自主地后退一步。',
            savedContent: '他不由自主地后退一步。',
            kind: 'text',
          },
        ],
        runLintSinglePatchFix: spyRunSingle,
        reloadFile: spyReload,
        runLintScan: runScanSpy,
        probeLintModel: vi.fn(async () => undefined),
      } as never);

      // Simulate mid-flight dirty edit while lintApplyFix IPC is in flight + readFile fails/unavailable
      bridge.lint.lintApplyFix.mockImplementationOnce(async () => {
        useAppStore.getState().updateFileContent(filePath, '他下意识地后退一步——用户在途新输入');
        return { ok: true, results: [{ chapterId: 'ch-1', filePath, written: true }] };
      });
      bridge.fs.readFile.mockRejectedValueOnce(new Error('disk temporarily locked'));

      const tZh = (key: string, vars?: Record<string, string | number>) =>
        translate('zh-CN', key, vars);
      const { container } = render(
        <ClosureFluentProvider>
          <LintPanel t={tZh} />
        </ClosureFluentProvider>,
      );

      // 1. Click candidate chip -> opens confirm alertdialog -> confirm invokes runLintSinglePatchFix
      const applyBtn = container.querySelector('[data-lint-apply-candidate]') as HTMLButtonElement;
      fireEvent.click(applyBtn);
      const dialog = await screen.findByRole('alertdialog');
      const confirmBtn = dialog.querySelector(
        '[data-lint-candidate-confirm-apply]',
      ) as HTMLButtonElement;
      act(() => confirmBtn.focus());
      await act(async () => {
        fireEvent.click(confirmBtn);
      });

      await waitFor(() => expect(spyRunSingle).toHaveBeenCalledTimes(1));
      expect(spyRunSingle).toHaveBeenCalledWith(
        expect.objectContaining({
          chapterId: 'ch-1',
          filePath,
          replacements: expect.any(Array),
        }),
      );
      expect(flushEventSpy).toHaveBeenCalledTimes(1);
      // Dirty in-flight tab MUST NEVER be wiped with reloadFile, even when readFile throws
      expect(spyReload).not.toHaveBeenCalled();
      expect(useAppStore.getState().openFiles.find((f) => f.path === filePath)?.content).toContain(
        '用户在途新输入',
      );

      // 2. When lintApplyFix returns { ok: false, error, message }, error toast is displayed
      useToastStore.setState({ toasts: [] });
      bridge.lint.lintApplyFix.mockResolvedValueOnce({
        ok: false,
        error: 'operation-failed',
        message: 'patch-conflict',
      });
      // Reset tab clean so pre-fix flush proceeds cleanly
      useAppStore.setState((s) => ({
        openFiles: s.openFiles.map((f) =>
          f.path === filePath ? { ...f, content: 'clean', savedContent: 'clean' } : f,
        ),
      }));

      fireEvent.click(container.querySelector('[data-lint-apply-candidate]') as HTMLButtonElement);
      const dialog2 = await screen.findByRole('alertdialog');
      const confirmBtn2 = dialog2.querySelector(
        '[data-lint-candidate-confirm-apply]',
      ) as HTMLButtonElement;
      act(() => confirmBtn2.focus());
      await act(async () => {
        fireEvent.click(confirmBtn2);
      });

      await waitFor(() => {
        expect(
          useToastStore
            .getState()
            .toasts.some((t) => t.level === 'error' && t.message.includes('patch-conflict')),
        ).toBe(true);
      });

      // 3. Stripped-store fallback path (when runLintSinglePatchFix is omitted) also dispatches flush event, skips reloadFile on dirty tab, and toasts error on { ok: false }
      flushEventSpy.mockClear();
      spyReload.mockClear();
      useToastStore.setState({ toasts: [] });
      useAppStore.setState({
        runLintSinglePatchFix: undefined,
        flushDirty: undefined,
        openFiles: [
          {
            id: 'f-lp',
            path: filePath,
            name: 'ch-1.md',
            content: 'dirty-before',
            savedContent: 'dirty-before',
            kind: 'text',
          },
        ],
      } as never);
      (bridge as unknown as { readFile?: unknown }).fs.readFile = undefined;
      bridge.lint.lintApplyFix.mockImplementationOnce(async () => {
        useAppStore.getState().updateFileContent(filePath, 'fallback-dirty-typing');
        return { ok: true, results: [{ chapterId: 'ch-1', filePath, written: true }] };
      });

      fireEvent.click(container.querySelector('[data-lint-apply-candidate]') as HTMLButtonElement);
      const dialog3 = await screen.findByRole('alertdialog');
      const confirmBtn3 = dialog3.querySelector(
        '[data-lint-candidate-confirm-apply]',
      ) as HTMLButtonElement;
      act(() => confirmBtn3.focus());
      await act(async () => {
        fireEvent.click(confirmBtn3);
      });

      await waitFor(() => expect(flushEventSpy).toHaveBeenCalledTimes(1));
      expect(spyReload).not.toHaveBeenCalled();
      expect(useAppStore.getState().openFiles.find((f) => f.path === filePath)?.content).toBe(
        'fallback-dirty-typing',
      );

      // 4. Stripped-store fallback also toasts error on { ok: false }
      useToastStore.setState({ toasts: [] });
      useAppStore.setState((s) => ({
        openFiles: s.openFiles.map((f) =>
          f.path === filePath ? { ...f, content: 'clean2', savedContent: 'clean2' } : f,
        ),
      }));
      bridge.lint.lintApplyFix.mockResolvedValueOnce({
        ok: false,
        error: 'operation-failed',
        message: 'fallback-err',
      });
      fireEvent.click(container.querySelector('[data-lint-apply-candidate]') as HTMLButtonElement);
      const dialog4 = await screen.findByRole('alertdialog');
      const confirmBtn4 = dialog4.querySelector(
        '[data-lint-candidate-confirm-apply]',
      ) as HTMLButtonElement;
      act(() => confirmBtn4.focus());
      await act(async () => {
        fireEvent.click(confirmBtn4);
      });
      await waitFor(() => {
        expect(
          useToastStore
            .getState()
            .toasts.some((t) => t.level === 'error' && t.message.includes('fallback-err')),
        ).toBe(true);
      });
    } finally {
      window.removeEventListener('closure:flush-pending-edits', flushEventSpy);
      bodyRectSpy.mockRestore();
      offsetParentSpy.mockRestore();
      useAppStore.setState({
        runLintSinglePatchFix: origRunSingle,
        flushDirty: origFlushDirty,
      } as never);
    }
  });
});
