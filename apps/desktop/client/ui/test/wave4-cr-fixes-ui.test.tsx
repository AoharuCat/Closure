import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultWritingRulesConfig,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import {
  computeChapterPositionMap,
  projectActiveSuppressions,
  projectAlignedCharacters,
  projectAlignedPropsAndLocations,
  type HorizonProjectionContext,
} from '../src/features/writing/referenceDrawer/referenceDrawerProjections';
import { swapFirstLineHeading } from '../src/features/writing/ChapterRuleCapsuleBar';
import { openOrCreateChapterForEpisode } from '../src/features/outline/episodeWritingBridge';
import {
  applyWorkbenchDraftWithConfirmation,
  CREATE_NEW_TARGET_ID,
  resolveDraftApplyTargets,
} from '../src/features/agent-panel/workbenchDraftApply';
import { resolveInlineAiModelRef } from '../src/features/editor/inlineAiEdit';
import { TiptapEditor } from '../src/features/editor/TiptapEditor';
import { LintPanel } from '../src/features/bottom-panel/LintPanel';
import { PhaseEpisodes } from '../src/features/outline/PhaseEpisodes';
import { AuditRescueDrawer } from '../src/features/writing/AuditRescueDrawer';
import type { ChapterAlignedReferenceResult } from '../src/features/writing/referenceDrawer/useChapterAlignedReference';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { setCachedWritingRules } from '../src/features/writing-rules/writingRulesApi';

function makeHorizonCtx(chapterId = 'ch-1', mainlineOrdinal = 1): HorizonProjectionContext {
  const chapterInfo = {
    chapterId,
    mainlineOrdinal,
    timelinePosition: mainlineOrdinal,
    displayNumber: String(mainlineOrdinal),
    chapterKind: 'mainline' as const,
    distributionMode: 'public_platform' as const,
    canonMemoryPolicy: 'full_canon_merge' as const,
  };
  return {
    chapterInfo,
    positionMap: new Map([[chapterId, chapterInfo]]),
    episodeIdToOrdinal: new Map([
      ['ep-1', 1],
      ['ep-10', 10],
    ]),
    maxTimelinePosition: mainlineOrdinal,
    fullCanonMergeActive: false,
  };
}

function makeRefForUiTest(
  rules: WritingRulesConfig = createDefaultWritingRulesConfig(),
): ChapterAlignedReferenceResult {
  return {
    hasActiveChapter: true,
    chapterInfo: {
      chapterId: 'ch-12',
      mainlineOrdinal: 12,
      timelinePosition: 12,
      displayNumber: '12',
      chapterKind: 'mainline',
      distributionMode: 'public_platform',
      canonMemoryPolicy: 'full_canon_merge',
    },
    horizonMode: 'pre_chapter_baseline',
    setHorizonMode: vi.fn(),
    maxChapterOrdinal: 11,
    maxTimelinePosition: 11,
    dualTrackSanitizedActive: false,
    fullCanonMergeActive: false,
    inSceneCount: 0,
    alignedCharacters: [],
    alignedRelationships: [],
    activeSuppressions: [],
    alignedPropsAndLocations: [],
    pendingPromises: [],
    activeGuardrails: [],
    writingRules: rules,
    chapterOverrides: {},
    pinnedCardIds: [],
    pinnedPromiseIds: [],
    effectiveRulesSummary: {
      bookDistributionProfile: rules.bookDistributionProfile,
      povMode: rules.cameraDiscipline.pov.mode,
      cameraDistance: rules.cameraDiscipline.pov.cameraDistance,
      eventSpeed: rules.cameraDiscipline.pacing.eventSpeed,
      expansion: rules.cameraDiscipline.pacing.expansion,
      endingDiscipline: rules.cameraDiscipline.pacing.endingDiscipline,
      fiveStageStyle: rules.fiveStageStyle,
      hasChapterOverrides: false,
      overrideCount: 0,
    },
    updateChapterOverrides: vi.fn(async () => undefined),
    togglePinnedCard: vi.fn(async () => undefined),
    togglePinnedPromise: vi.fn(async () => undefined),
    reloadWritingRules: vi.fn(async () => undefined),
  };
}

describe('CR-wave4-8 UI Negative Regression Suite', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    useToastStore.setState({ toasts: [] });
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

    (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
      saveEpisodeBatchPrecheckCache: vi.fn(async () => undefined),
      loadEpisodeBatchPrecheckCache: vi.fn(async () => null),
      clearEpisodeBatchPrecheckCache: vi.fn(async () => undefined),
      fs: {
        readFile: vi.fn(async () => null),
        writeFile: vi.fn(async () => true),
        createEntry: vi.fn(async () => true),
        readDirectory: vi.fn(async () => []),
        deleteProjectFile: vi.fn(async () => undefined),
      },
      project: { syncChaptersMeta: vi.fn(async () => ({ ok: true })) },
      setting: { syncField: vi.fn(async () => undefined) },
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
        projectId: 'proj-cr8',
        name: 'CR8 测试',
        path: '/cr8-novel',
        type: 'novel',
      },
      novelChapters: [],
      openFiles: [],
      creativeFields: {},
      fieldMetadata: {},
      writingChapterId: null,
      lintReport: null,
      lintChapterFiles: [],
      lintSkipped: [],
      lintFixPatches: [],
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('CR8-1: referenceDrawerProjections avoids decimal title misclassification, enforces visibility, fails closed on revealed without plannedRevealEpisodeRef, and rejects ep-1 vs ep-10 substring hit', () => {
    const posMap = computeChapterPositionMap([
      { id: 'ch-1', title: '第1章 起风', sortOrder: 0, status: 'draft', sections: [] },
      { id: 'ch-2', title: '第2章 相遇', sortOrder: 1, status: 'draft', sections: [] },
      { id: 'ch-3', title: '第3章 3.14 圆周谜题', sortOrder: 2, status: 'draft', sections: [] },
      { id: 'ch-4', title: 'π=3.14 暗号', sortOrder: 3, status: 'draft', sections: [] },
      {
        id: 'ch-4-5',
        title: '番外 微光',
        sortOrder: 4,
        status: 'draft',
        chapterKind: 'interlude_bonus',
        displayNumber: '4.5',
        sections: [],
      },
      { id: 'ch-5', title: '第5章 破局', sortOrder: 5, status: 'draft', sections: [] },
    ]);
    expect(posMap.get('ch-3')?.chapterKind).toBe('mainline');
    expect(posMap.get('ch-3')?.displayNumber).toBe('3');
    expect(posMap.get('ch-4')?.chapterKind).toBe('mainline');
    expect(posMap.get('ch-4')?.displayNumber).toBe('4');
    expect(posMap.get('ch-4-5')?.chapterKind).toBe('interlude_bonus');
    expect(posMap.get('ch-4-5')?.displayNumber).toBe('4.5');
    expect(posMap.get('ch-5')?.displayNumber).toBe('5');

    const ctx = makeHorizonCtx('ch-1', 1);
    const chars = projectAlignedCharacters(ctx, {
      activeEpisode: { id: 'ep-1', title: '第1集 林澈与秘密人物' },
      rawAssetCards: [
        {
          id: 'char-hero',
          name: '林澈',
          cardType: 'character',
          masqueradeIdentities: [
            {
              id: 'm1',
              codename: '夜隼',
              publicPersona: '书生',
              status: 'revealed',
            },
          ],
        },
        {
          id: 'char-hidden',
          name: '隐藏幕后人',
          cardType: 'character',
          visibility: 'author_only',
        },
      ],
      textEntityHits: new Map([
        ['char-hero', ['林澈']],
        ['char-hidden', ['隐藏幕后人']],
      ]),
      rawEpisodes: [],
      memoryEntries: [],
      ipcStateByCardName: {},
      characterNameById: new Map(),
    });
    expect(chars.some((c) => c.id === 'char-hidden')).toBe(false);
    expect(chars[0]?.masquerades[0]?.isExposedAtHorizon).toBe(false);

    const props = projectAlignedPropsAndLocations(
      ctx,
      { id: 'ep-1', title: '皇室密匣与普通灯笼' },
      [
        { id: 'prop-vis', name: '普通灯笼', cardType: 'prop', summary: '照明' },
        {
          id: 'prop-secret',
          name: '皇室密匣',
          cardType: 'prop',
          visibility: 'secret',
          summary: '底牌',
        },
      ],
      new Map([
        ['prop-vis', ['普通灯笼']],
        ['prop-secret', ['皇室密匣']],
      ]),
    );
    expect(props.map((p) => p.id)).toEqual(['prop-vis']);

    const suppressions = projectActiveSuppressions(
      ctx,
      [
        {
          id: 'gf-1',
          name: '星陨印',
          suppressionArcs: [
            {
              id: 'arc-10',
              name: '第十集封禁',
              suppressedAtEpisodeRange: 'ep-10',
              currentlyActive: false,
            },
          ],
        },
      ],
      'ep-1',
    );
    expect(suppressions).toEqual([]);
  });

  it('CR8-2: swapFirstLineHeading keeps $ literal safe; episodeWritingBridge checks contentFile & disk, sorts insertion, and rolls back on flush failure; workbenchDraftApply guards setting_note & summary-as-prose & flush rollback', async () => {
    const swapped = swapFirstLineHeading(
      '---\norder: 0\ntitle: 旧题\n---\n\n# 旧题\n正文',
      '$30M Penalty $& Keep',
    );
    expect(swapped).toContain("title: '$30M Penalty $& Keep'");
    expect(swapped).toContain('# $30M Penalty $& Keep');

    const desktop = window.closureDesktop as unknown as {
      readDirectory: ReturnType<typeof vi.fn>;
      deleteProjectFile: ReturnType<typeof vi.fn>;
      syncChaptersMeta: ReturnType<typeof vi.fn>;
      readFile: ReturnType<typeof vi.fn>;
    };
    desktop.fs.readDirectory.mockResolvedValue([
      { name: '第02章.md', path: '/cr8-novel/chapters/第02章.md', isDirectory: false },
    ]);
    useAppStore.setState({
      novelChapters: [
        {
          id: 'ch-1',
          title: '第1章',
          sortOrder: 0,
          status: 'draft',
          sections: [{ id: 's1', sortOrder: 0, contentFile: 'chapters/ch-1.md' }],
        },
        {
          id: 'ch-3',
          title: '第3章',
          sortOrder: 2,
          status: 'draft',
          sections: [{ id: 's3', sortOrder: 0, contentFile: 'chapters/ch-3.md' }],
        },
      ],
    });
    const createdSorted = await openOrCreateChapterForEpisode({
      episode: { id: 'ep-2', index: 1, title: '第2章 插队' },
      action: 'create',
      t: (k) => k,
    });
    expect(createdSorted.ok).toBe(true);
    expect(createdSorted.chapter?.sections[0]?.contentFile).toBe('chapters/第02章-2.md');
    expect(useAppStore.getState().novelChapters.map((c) => c.sortOrder)).toEqual([0, 1, 2]);

    desktop.project.syncChaptersMeta.mockResolvedValueOnce({ ok: false, error: 'disk-full' });
    const prevIds = useAppStore.getState().novelChapters.map((c) => c.id);
    const failedCreate = await openOrCreateChapterForEpisode({
      episode: { id: 'ep-4', index: 3, title: '第4章 回滚' },
      action: 'create',
      t: (k) => k,
    });
    expect(failedCreate.ok).toBe(false);
    expect(useAppStore.getState().novelChapters.map((c) => c.id)).toEqual(prevIds);
    expect(desktop.fs.deleteProjectFile).toHaveBeenCalledWith('/cr8-novel', 'chapters/第04章.md');

    const targets = resolveDraftApplyTargets({
      draft: { title: '草稿', body: '正文', draftType: 'chapter_prose' },
      novelChapters: [
        {
          id: 'ch-1',
          title: '第1章',
          summary: '不该冒充正文的梗概',
          sortOrder: 0,
          status: 'draft',
          sections: [],
        },
      ],
      writingChapterId: 'ch-1',
      episodeOutlines: [],
      assetCards: [],
      openFiles: [],
      projectPath: '/cr8-novel',
    });
    expect(targets.chapterOptions[0]?.existingExcerpt).toBeUndefined();

    desktop.fs.readFile.mockResolvedValueOnce('# Existing Setting\nOld details');
    const noteBlocked = await applyWorkbenchDraftWithConfirmation({
      draft: { id: 'd1', title: '世界设定', body: '新内容', draftType: 'setting_card' },
      projectPath: '/cr8-novel',
      targetKind: 'setting_note',
      targetId: 'setting_note',
    });
    expect(noteBlocked.ok).toBe(false);
    if (!noteBlocked.ok) {
      expect(noteBlocked.requiresConfirmation).toBe(true);
      expect(noteBlocked.error).toBe('workbench.drafts.apply.settingNoteExistsError');
    }

    desktop.project.syncChaptersMeta.mockResolvedValueOnce({ ok: false, error: 'meta-write-fail' });
    desktop.fs.deleteProjectFile.mockClear();
    const beforeRollback = useAppStore.getState().novelChapters.length;
    const draftRollback = await applyWorkbenchDraftWithConfirmation({
      draft: { id: 'd2', title: '失败新章', body: '正文内容', draftType: 'chapter_prose' },
      projectPath: '/cr8-novel',
      targetKind: 'chapter_prose',
      targetId: CREATE_NEW_TARGET_ID,
    });
    expect(draftRollback.ok).toBe(false);
    expect(useAppStore.getState().novelChapters).toHaveLength(beforeRollback);
    expect(desktop.fs.deleteProjectFile).toHaveBeenCalled();
  });

  it('CR8-3: inlineAiEdit resolves configured enabled model key and TiptapEditor avoids stale prop bounce, normalizes multi-para drift, rejects prefix drift, and preserves rewrite/custom+customInstruction fallback', async () => {
    const resolved = resolveInlineAiModelRef({
      keys: [
        {
          id: 'key-emb',
          name: 'Embed',
          protocol: 'openai-compatible',
          baseUrl: 'https://emb.local/v1',
          apiKey: 'k',
          models: [
            { id: 'text-embedding-3', alias: 'embed', enabled: true, capability: 'embedding' },
          ],
        },
        {
          id: 'key-main',
          name: 'Main',
          protocol: 'openai-compatible',
          baseUrl: 'https://main.local/v1',
          apiKey: 'k',
          models: [
            { id: 'disabled-m', alias: 'disabled', enabled: false, capability: 'text' },
            { id: 'prose-v1', alias: 'prose', enabled: true, capability: 'text' },
          ],
        },
      ],
    });
    expect(resolved).toEqual({ keyId: 'key-main', modelId: 'prose-v1' });

    const desktop = window.closureDesktop as unknown as {
      models?: Record<string, unknown>;
    };
    const generateText = vi.fn();
    desktop.models = { ...(desktop.models ?? {}), generateText };
    const onSelectionAction = vi.fn();
    const longPrefix = '甲乙丙丁戊己庚辛壬癸'.repeat(5);
    let current = `${longPrefix}\n\n第一段\n\n第二段`;
    const onChange = vi.fn((next: string) => {
      current = next;
    });

    // 1. Stale parent prop re-render after onChange does NOT bounce editor buffer backwards
    generateText.mockResolvedValueOnce({ text: '续写补丁' });
    const bounceView = render(
      <TiptapEditor
        content={'初始基线'}
        editable={true}
        format="markdown"
        bubbleMenu={true}
        onChange={onChange}
        onSelectionAction={onSelectionAction}
      />,
    );
    await act(async () => {
      fireEvent.click(await screen.findByTestId('tiptap-ai-continue-btn'));
    });
    await waitFor(() => {
      expect(screen.getByTestId('inline-ai-accept-btn')).toBeInTheDocument();
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('inline-ai-accept-btn'));
    });
    expect(current).toContain('续写补丁');
    bounceView.rerender(
      <TiptapEditor
        content={'初始基线'}
        editable={true}
        format="markdown"
        bubbleMenu={true}
        onChange={onChange}
        onSelectionAction={onSelectionAction}
      />,
    );
    expect(screen.getByRole('textbox')).toHaveTextContent('续写补丁');
    cleanup();

    // 2. Multi-paragraph selection ("\n\n" <-> "\n") recovers shifted offset when prefixTail matches, and fails on prefixContext drift
    current = `${longPrefix}\n\n第一段\n\n第二段`;
    generateText.mockResolvedValueOnce({ text: '合并润色后' });
    const driftView = render(
      <TiptapEditor
        content={current}
        editable={true}
        format="markdown"
        bubbleMenu={true}
        onChange={onChange}
        onSelectionAction={onSelectionAction}
      />,
    );
    const selectMultiPara = async (root: HTMLElement) => {
      const ps = root.querySelectorAll('.ProseMirror p');
      expect(ps.length).toBeGreaterThanOrEqual(3);
      const startP = ps[ps.length - 2]!;
      const endP = ps[ps.length - 1]!;
      await act(async () => {
        (root.querySelector('.ProseMirror') as HTMLElement).focus();
        const domSel = window.getSelection()!;
        domSel.removeAllRanges();
        const range = document.createRange();
        range.setStart(startP.firstChild!, 0);
        range.setEnd(endP.firstChild!, endP.textContent?.length ?? 0);
        domSel.addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
        await new Promise((r) => setTimeout(r, 40));
      });
    };

    await selectMultiPara(driftView.container);
    const wrapper1 = driftView.container.querySelector('.tiptap-wrapper')!;
    fireEvent.contextMenu(wrapper1, { clientX: 20, clientY: 20 });
    const polishMenu1 = await screen.findByRole('menuitem', { name: 'AI 润色' });
    await act(async () => {
      fireEvent.click(polishMenu1);
    });
    await waitFor(() => {
      expect(screen.getByTestId('inline-ai-accept-btn')).toBeInTheDocument();
    });
    // Prepend external paragraph BEFORE the 40-char prefixTail -> offsets shift, prefixTail still matches -> clean apply!
    driftView.rerender(
      <TiptapEditor
        content={`外部前插段落\n\n${longPrefix}\n\n第一段\n\n第二段`}
        editable={true}
        format="markdown"
        bubbleMenu={true}
        onChange={onChange}
        onSelectionAction={onSelectionAction}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId('inline-ai-accept-btn'));
    });
    expect(screen.queryByTestId('inline-ai-preview-error')).toBeNull();
    expect(current).toContain('合并润色后');
    expect(current).not.toContain('第二段');
    cleanup();

    // Now test prefixContext drift -> must fail closed with editor.aiAnchorDrift
    generateText.mockResolvedValueOnce({ text: '不应落地' });
    const badPrefixView = render(
      <TiptapEditor
        content={`旧前置句\n\n第一段\n\n第二段`}
        editable={true}
        format="markdown"
        bubbleMenu={true}
        onChange={onChange}
        onSelectionAction={onSelectionAction}
      />,
    );
    await selectMultiPara(badPrefixView.container);
    fireEvent.contextMenu(badPrefixView.container.querySelector('.tiptap-wrapper')!, {
      clientX: 20,
      clientY: 20,
    });
    const polishMenu2 = await screen.findByRole('menuitem', { name: 'AI 润色' });
    await act(async () => {
      fireEvent.click(polishMenu2);
    });
    await waitFor(() => {
      expect(screen.getByTestId('inline-ai-accept-btn')).toBeInTheDocument();
    });
    badPrefixView.rerender(
      <TiptapEditor
        content={`被外部篡改的前置句\n\n第一段\n\n第二段`}
        editable={true}
        format="markdown"
        bubbleMenu={true}
        onChange={onChange}
        onSelectionAction={onSelectionAction}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId('inline-ai-accept-btn'));
    });
    await waitFor(() => {
      expect(screen.getByTestId('inline-ai-preview')).toHaveAttribute(
        'data-inline-ai-status',
        'error',
      );
    });
    cleanup();

    // 3. Missing closureDesktop.generateText preserves real mode ('rewrite' & 'custom') + customInstruction in onSelectionAction
    delete desktop.models.generateText;
    const fallbackView = render(
      <TiptapEditor
        content={'前文。\n\n待改写目标句'}
        editable={true}
        format="markdown"
        bubbleMenu={true}
        onChange={onChange}
        onSelectionAction={onSelectionAction}
      />,
    );
    const psFallback = fallbackView.container.querySelectorAll('.ProseMirror p');
    const targetP = psFallback[psFallback.length - 1]!;
    await act(async () => {
      (fallbackView.container.querySelector('.ProseMirror') as HTMLElement).focus();
      const domSel = window.getSelection()!;
      domSel.removeAllRanges();
      const range = document.createRange();
      range.setStart(targetP.firstChild!, 0);
      range.setEnd(targetP.firstChild!, targetP.textContent?.length ?? 0);
      domSel.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      await new Promise((r) => setTimeout(r, 40));
    });
    fireEvent.contextMenu(fallbackView.container.querySelector('.tiptap-wrapper')!, {
      clientX: 20,
      clientY: 20,
    });
    const rewriteMenu = await screen.findByRole('menuitem', { name: 'AI 改写' });
    await act(async () => {
      fireEvent.click(rewriteMenu);
    });
    expect(onSelectionAction).toHaveBeenCalledWith(
      'rewrite',
      expect.objectContaining({ text: '待改写目标句' }),
    );

    const customToggle = screen.queryByTestId('bubble-ai-custom-toggle');
    if (customToggle) {
      fireEvent.mouseDown(customToggle);
      const customInput = await screen.findByTestId('bubble-ai-custom-input');
      fireEvent.change(customInput, { target: { value: '收紧悬疑节奏' } });
      await act(async () => {
        fireEvent.keyDown(customInput, { key: 'Enter', isComposing: false, keyCode: 13 });
      });
      expect(onSelectionAction).toHaveBeenCalledWith(
        'custom',
        expect.objectContaining({ text: '待改写目标句', customInstruction: '收紧悬疑节奏' }),
      );
    }
  });

  it('CR8-4: LintPanel treats windowSize<=0 as empty radar slice & keeps modal on failed single patch; lintSlice flushes markdown/undefined tabs and limits legacy applied to matching chapter', async () => {
    setCachedWritingRules('/cr8-novel', {
      ...createDefaultWritingRulesConfig(),
      cameraDiscipline: {
        ...createDefaultWritingRulesConfig().cameraDiscipline,
        rhetoric: {
          ...createDefaultWritingRulesConfig().cameraDiscipline.rhetoric,
          crossChapterRepetitionWindow: 0,
        },
      },
    });
    const desktop = window.closureDesktop as unknown as {
      readFile: ReturnType<typeof vi.fn>;
      lintApplyFix: ReturnType<typeof vi.fn>;
    };
    const saveFile = vi.fn(async () => true);
    const runLintSinglePatchFixFail = vi.fn(async () => false);
    useAppStore.setState({
      novelChapters: [
        {
          id: 'ch-1',
          title: '第1章',
          sortOrder: 0,
          status: 'draft',
          sections: [{ id: 's1', sortOrder: 0, contentFile: 'chapters/ch-1.md' }],
        },
      ],
      openFiles: [
        {
          id: 'tab-md',
          path: '/cr8-novel/chapters/ch_1.md',
          name: 'ch_1.md',
          content: '未存编辑',
          savedContent: '旧盘面',
          kind: 'markdown' as never,
        },
      ],
      lintReport: {
        chapters: [
          {
            chapterId: 'ch_1',
            issues: [
              {
                ruleId: 'slop-1',
                namespace: 'deslop',
                title: '套话',
                level: 'medium',
                review: 'none',
                fixability: 'candidate',
                chapterId: 'ch_1',
                line: 1,
                column: 1,
                endLine: 1,
                endColumn: 3,
                match: '突然',
                context: { before: '', current: '突然', after: '' },
                fix: { replacements: ['骤然', '陡然'] },
              },
            ],
            densityIssues: [],
            summary: { total: 1, high: 0, medium: 1, low: 0, visibleChars: 100 },
            upstream: { repo: 'r', commit: 'c', ruleVersion: 'v' },
          },
        ],
        generatedAt: '2026-08-21T00:00:00.000Z',
        stats: { chapters: 1, total: 1, high: 0, medium: 1, low: 0, densityIssues: 0 },
      },
      lintChapterFiles: [
        { chapterId: 'ch_1', title: '第1章', filePath: '/cr8-novel/chapters/ch_1.md' },
      ],
      saveFile,
      flushDirty: undefined,
      saveAllOpenFiles: undefined,
      runLintSinglePatchFix: runLintSinglePatchFixFail,
      runLintScan: vi.fn(async () => undefined),
      reloadFile: vi.fn(async () => undefined),
    } as never);

    render(
      <ClosureFluentProvider>
        <LintPanel t={(k) => k} />
      </ClosureFluentProvider>,
    );
    // 1. Clicking single candidate & failing patch keeps the candidate confirmation dialog open
    const candidateApplyBtn = document.querySelector(
      '[data-lint-apply-candidate="ch_1:slop-1:1:1:0"]',
    ) as HTMLElement;
    expect(candidateApplyBtn).not.toBeNull();
    await act(async () => {
      fireEvent.click(candidateApplyBtn);
    });
    const confirmSurface = await waitFor(() => {
      const el = document.querySelector('[data-lint-candidate-confirm]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(confirmSurface).toBeInTheDocument();
    const confirmApplyBtn = document.querySelector(
      '[data-lint-candidate-confirm-apply]',
    ) as HTMLElement;
    await act(async () => {
      fireEvent.click(confirmApplyBtn);
    });
    expect(runLintSinglePatchFixFail).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-lint-candidate-confirm]')).not.toBeNull();

    // 2. Switching to Repetition Radar with windowSize<=0 scans zero chapters
    const radarToggle = document.querySelector('[data-lint-view="radar"]') as HTMLElement;
    expect(radarToggle).not.toBeNull();
    fireEvent.click(radarToggle);
    await waitFor(() => {
      expect(desktop.fs.readFile).not.toHaveBeenCalled();
    });
    cleanup();

    // 3. Re-mount / reset real runLintSinglePatchFix from store and test markdown tab flush + chapter-targeted legacy { applied }
    useAppStore.setState(
      (prev) =>
        ({
          ...prev,
          runLintSinglePatchFix: useAppStore.getInitialState().runLintSinglePatchFix,
        }) as never,
    );
    desktop.lint.lintApplyFix.mockResolvedValueOnce({ applied: 1, chapterId: 'ch_1' });
    const ok = await useAppStore.getState().runLintSinglePatchFix({
      chapterId: 'ch_1',
      filePath: 'chapters/ch_1.md',
      ruleId: 'r1',
      span: { line: 1, column: 1, endLine: 1, endColumn: 2 },
      replacements: ['好'],
    });
    expect(ok).toBe(true);
    expect(saveFile).toHaveBeenCalledWith('/cr8-novel/chapters/ch_1.md');
  });

  it('CR8-5: AuditRescueDrawer preserves initial snapshot across single+batch apply & increments 12.5->12.6; PhaseEpisodes resets state & guards stale precheck responses across phase switch', async () => {
    const chapters = [
      {
        id: 'ch-12',
        title: '第12章',
        sortOrder: 11,
        status: 'draft' as const,
        sections: [{ id: 's12', sortOrder: 0, contentFile: 'chapters/ch-12.md' }],
      },
      {
        id: 'ch-12-5',
        title: '第12.5章 福利',
        sortOrder: 12,
        status: 'draft' as const,
        chapterKind: 'interlude_bonus' as const,
        displayNumber: '12.5',
        sourceMainlineChapterId: 'ch-12',
        sections: [{ id: 's125', sortOrder: 0, contentFile: 'chapters/ch-12-5.md' }],
      },
    ];
    const uncut =
      '# 第12章\n\n第一处衣衫尽褪且赤裸交缠。\n\n中立锚锁正文。\n\n第二处两人再次赤裸且撕扯。';
    useAppStore.setState({
      novelChapters: chapters,
      openFiles: [
        {
          id: 't12',
          path: '/cr8-novel/chapters/ch-12.md',
          name: 'ch-12.md',
          content: uncut,
          savedContent: uncut,
          kind: 'text',
        },
      ],
    });
    render(
      <ClosureFluentProvider>
        <AuditRescueDrawer
          open={true}
          onClose={vi.fn()}
          chapter={chapters[0]!}
          manuscriptPath="/cr8-novel/chapters/ch-12.md"
          reference={makeRefForUiTest()}
        />
      </ClosureFluentProvider>,
    );

    const saveBonusBtn = await screen.findByTestId('save-uncut-to-bonus-btn');
    expect(saveBonusBtn).toHaveTextContent('12.6');

    await waitFor(() => {
      expect(
        document.querySelectorAll('[data-testid^="apply-single-anchor-"]').length,
      ).toBeGreaterThanOrEqual(2);
    });
    const singleBtns = Array.from(
      document.querySelectorAll('[data-testid^="apply-single-anchor-"]'),
    );
    await act(async () => {
      fireEvent.click(singleBtns[0]!);
    });

    const desktop = window.closureDesktop as unknown as { writeFile: ReturnType<typeof vi.fn> };
    const snapWriteCountAfterSingle = desktop.fs.writeFile.mock.calls.filter(([p]) =>
      String(p).includes('pre_audit_uncut'),
    ).length;

    await act(async () => {
      fireEvent.click(saveBonusBtn);
    });
    const bonusMeta = useAppStore
      .getState()
      .novelChapters.find(
        (ch) => ch.chapterKind === 'interlude_bonus' && ch.displayNumber === '12.6',
      );
    expect(bonusMeta).toBeDefined();
    const bonusRelPath = bonusMeta!.sections[0]?.contentFile ?? bonusMeta!.id;
    const bonusTab = useAppStore
      .getState()
      .openFiles.find((f) => f.path.includes(bonusRelPath) || f.path.includes(bonusMeta!.id));
    expect(bonusTab?.content).toContain('衣衫尽褪');
    expect(bonusTab?.content).toContain('撕扯');

    await act(async () => {
      fireEvent.click(screen.getByTestId('apply-audit-rescue-btn'));
    });
    const snapWriteCountAfterBatch = desktop.fs.writeFile.mock.calls.filter(([p]) =>
      String(p).includes('pre_audit_uncut'),
    ).length;
    expect(snapWriteCountAfterBatch).toBe(snapWriteCountAfterSingle);

    let resolveLate: ((v: unknown) => void) | null = null;
    const desk = window.closureDesktop as unknown as {
      setting: { runEpisodeBatchReview: ReturnType<typeof vi.fn> };
    };
    desk.setting.runEpisodeBatchReview = vi.fn(
      () =>
        new Promise((res) => {
          resolveLate = res;
        }),
    );

    const phaseT = (k: string, vars?: Record<string, string | number>) =>
      vars ? `${k}:${JSON.stringify(vars)}` : k;
    const episodeStructure = { canResolve: () => false, onView: vi.fn() };
    const { rerender } = render(
      <ClosureFluentProvider>
        <PhaseEpisodes
          phaseId="phase-1"
          phaseTitle="第一卷"
          episodes={[
            {
              id: 'ep-1',
              index: 0,
              title: '第1集',
              phase_ref: 'phase-1',
              summary: 'x',
              dependsOn: [],
              status: 'planned',
              character_progressions: [],
              emotional_beats: [],
              pacing_beats: [],
              foreshadowing: [],
              payoffs: [],
            },
          ]}
          closing={false}
          episodesLocked={false}
          aiDisabled={false}
          onAddEpisode={vi.fn()}
          onUpdateEpisode={vi.fn()}
          onRemoveEpisode={vi.fn()}
          onRefineEpisodes={vi.fn()}
          episodeStructure={episodeStructure}
          onDiscussEpisode={vi.fn()}
          onSendWorkbenchPrecheck={vi.fn()}
          t={phaseT}
        />
      </ClosureFluentProvider>,
    );

    const runPrecheckBtn = document.querySelector(
      '[data-action="run-episode-batch-precheck"]',
    ) as HTMLElement;
    expect(runPrecheckBtn).not.toBeNull();
    fireEvent.click(runPrecheckBtn);
    rerender(
      <ClosureFluentProvider>
        <PhaseEpisodes
          phaseId="phase-2"
          phaseTitle="第二卷"
          episodes={[
            {
              id: 'ep-2',
              index: 1,
              title: '第2集',
              phase_ref: 'phase-2',
              summary: 'y',
              dependsOn: [],
              status: 'planned',
              character_progressions: [],
              emotional_beats: [],
              pacing_beats: [],
              foreshadowing: [],
              payoffs: [],
            },
          ]}
          closing={false}
          episodesLocked={false}
          aiDisabled={false}
          onAddEpisode={vi.fn()}
          onUpdateEpisode={vi.fn()}
          onRemoveEpisode={vi.fn()}
          onRefineEpisodes={vi.fn()}
          episodeStructure={episodeStructure}
          onDiscussEpisode={vi.fn()}
          onSendWorkbenchPrecheck={vi.fn()}
          t={phaseT}
        />
      </ClosureFluentProvider>,
    );
    await act(async () => {
      resolveLate?.({ ok: false, error: 'stale-phase-1-error' });
    });
    expect(screen.queryByText(/stale-phase-1-error/)).toBeNull();
  });
});
