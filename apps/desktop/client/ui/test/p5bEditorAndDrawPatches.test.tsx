import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Editor } from '@tiptap/react';
import type { NextBeatCardDto } from '@closure/shared-contracts';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { useCocreationModalStore } from '../src/features/cocreation/cocreationModalStore';
import { DrawVariantsModal } from '../src/features/cocreation/DrawVariantsModal';
import { NextBeatCardsPopover } from '../src/features/editor/NextBeatCardsPopover';
import { useTiptapNextBeatCards } from '../src/features/editor/useTiptapNextBeatCards';
import { resolveChainNodeIcon } from '../src/features/writing/chainNodeIcons';

const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);

function wrapUi(ui: React.ReactElement) {
  return render(<ClosureFluentProvider>{ui}</ClosureFluentProvider>);
}

function makeFakeEditor(initialText: string): {
  editor: Editor;
  setText: (next: string) => void;
} {
  let docText = initialText;
  const editor = {
    isDestroyed: false,
    state: {
      get doc() {
        return {
          textContent: docText,
          content: { size: docText.length + 2 },
          textBetween: (from: number, to: number) =>
            docText.slice(Math.max(0, from - 1), Math.max(0, to - 1)),
        };
      },
      selection: { from: 1, to: 1, empty: true },
    },
  } as unknown as Editor;
  return {
    editor,
    setText: (next: string) => {
      docText = next;
    },
  };
}

describe('P5B: NextBeatCardsPopover badge cap & hook label hygiene', () => {
  afterEach(() => cleanup());

  it('never renders raw hookPromiseId and strictly caps Fluent Badge count to <= 2 per card', () => {
    const cards: NextBeatCardDto[] = [
      {
        title: '雨夜来客',
        beatSummary: '林栖在门廊发现染血信封。',
        involvedCharacterIds: ['char_lin'],
        hookPromiseId: 'hook_secret_42',
        emotionShift: '猜疑骤升',
        respectsAdvanceCap: false,
        unknownCharactersFlagged: ['黑衣信使'],
      },
      {
        title: '旧钟回响',
        beatSummary: '阁楼座钟在子时自行停摆。',
        involvedCharacterIds: ['char_lin'],
        hookPromiseId: 'prom_clock_01',
        emotionShift: '寒意渐深',
        respectsAdvanceCap: true,
        unknownCharactersFlagged: [],
      },
    ];

    wrapUi(
      <NextBeatCardsPopover
        state={{ status: 'ready', cards }}
        characterNameById={new Map([['char_lin', '林栖']])}
        hookTitleById={new Map([['prom_clock_01', '阁楼停摆的座钟']])}
        canScenarioPivot
        onContinueWithCard={vi.fn()}
        onScenarioPivot={vi.fn()}
        onClose={vi.fn()}
        t={tZh}
      />,
    );

    // Card 0 has all 4 signals: unresolved hook falls back cleanly (no raw ID), and <= 2 badges (both warnings).
    const card0 = screen.getByTestId('next-beat-card-0');
    expect(card0.textContent).not.toContain('hook_secret_42');
    expect(screen.getByTestId('next-beat-hook-0')).toHaveTextContent(
      tZh('editor.nextBeatsHookLinked'),
    );
    expect(screen.getByTestId('next-beat-pacing-warn-0')).toBeInTheDocument();
    expect(screen.getByTestId('next-beat-unknown-chars-0')).toBeInTheDocument();
    expect(card0.querySelectorAll('.fui-Badge').length).toBeLessThanOrEqual(2);
    expect(card0.textContent).toContain('猜疑骤升');

    // Card 1 resolves promise title via hookTitleById, never leaks prom_clock_01, and has <= 2 badges.
    const card1 = screen.getByTestId('next-beat-card-1');
    expect(card1.textContent).not.toContain('prom_clock_01');
    expect(screen.getByTestId('next-beat-hook-1')).toHaveTextContent('阁楼停摆的座钟');
    expect(card1.querySelectorAll('.fui-Badge').length).toBeLessThanOrEqual(2);
  });
});

describe('P5B: useTiptapNextBeatCards lifecycle, stale selection guard & targetChapterId', () => {
  beforeEach(() => {
    useCocreationModalStore.getState().closeDrawModal();
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      activePage: 'editor',
      mainView: 'editor',
      activeFilePath: 'C:/books/p5b/chapters/ch02.md',
      writingChapterId: 'ch02',
      activeChapterId: 'ch02',
      currentProject: { projectId: 'p5b', name: 'P5B Book', path: 'C:/books/p5b' } as never,
      novelChapters: [
        { id: 'ch01', title: '第一章', file: 'chapters/ch01.md', order: 1 } as never,
        { id: 'ch02', title: '第二章', file: 'chapters/ch02.md', order: 2 } as never,
      ],
      creativeFields: {
        promise_registry: {
          version: 1,
          updatedBy: 'user',
          promises: [
            { id: 'prom_letter', title: '染血信封的来历', summary: '谁送来的信', status: 'open' },
          ],
        },
      } as never,
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('invalidates in-flight request and resets state on project/chapter/sandbox/editor change', async () => {
    let resolveDraw!: (val: unknown) => void;
    const runDrawMock = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveDraw = resolve;
        }),
    );
    vi.stubGlobal('closureDesktop', { agent: { runDrawVariants: runDrawMock } });

    const { editor } = makeFakeEditor('夜色渐沉。');
    const mountedRef = { current: true };

    const { result, rerender } = renderHook(
      (props: { projectPath: string | null; isSandbox: boolean; ed: Editor }) =>
        useTiptapNextBeatCards({
          editor: props.ed,
          editable: true,
          activeProjectPath: props.projectPath,
          isSandboxShowcase: props.isSandbox,
          rawAssetCards: [],
          mountedRef,
          readBaseline: () => ({ baselineText: '夜色渐沉。' }),
          clearInlinePreview: vi.fn(),
          flushChange: vi.fn(),
          triggerInlineAi: vi.fn(),
          t: tZh,
        }),
      { initialProps: { projectPath: 'C:/books/p5b', isSandbox: false, ed: editor } },
    );

    let reqPromise!: Promise<void>;
    act(() => {
      reqPromise = result.current.request();
    });
    expect(result.current.popoverProps?.state.status).toBe('loading');

    // Switch chapter while request is in flight -> resets immediately & invalidates late reply.
    act(() => {
      useAppStore.setState({
        writingChapterId: 'ch01',
        activeChapterId: 'ch01',
        activeFilePath: 'C:/books/p5b/chapters/ch01.md',
      });
    });
    expect(result.current.popoverProps).toBeNull();

    await act(async () => {
      resolveDraw({
        nextBeatCards: [
          {
            title: '过时卡片',
            beatSummary: '不应回写',
            involvedCharacterIds: [],
            emotionShift: '平缓',
            respectsAdvanceCap: true,
          },
        ],
      });
      await reqPromise;
    });
    expect(result.current.popoverProps).toBeNull();

    // Also resets cleanly when switching project or sandbox mode.
    runDrawMock.mockResolvedValueOnce({
      nextBeatCards: [
        {
          title: '新卡',
          beatSummary: '摘要',
          involvedCharacterIds: [],
          emotionShift: '紧张',
          respectsAdvanceCap: true,
        },
      ],
    });
    await act(async () => {
      await result.current.request();
    });
    expect(result.current.popoverProps?.state.status).toBe('ready');

    rerender({ projectPath: 'C:/books/other', isSandbox: false, ed: editor });
    expect(result.current.popoverProps).toBeNull();
  });

  it('drops stale selectionSnapshot after user edits and forwards targetChapterId on scenario pivot', async () => {
    const card: NextBeatCardDto = {
      title: '暗巷对峙',
      beatSummary: '两人亮出旧信物。',
      involvedCharacterIds: [],
      hookPromiseId: 'prom_letter',
      emotionShift: '剑拔弩张',
      respectsAdvanceCap: true,
    };
    const runDrawMock = vi.fn().mockResolvedValue({ nextBeatCards: [card] });
    vi.stubGlobal('closureDesktop', { agent: { runDrawVariants: runDrawMock } });

    const { editor, setText } = makeFakeEditor('雨点砸在青石板上。');
    let liveBaseline = '雨点砸在青石板上。';
    const triggerInlineAi = vi.fn();
    const mountedRef = { current: true };

    const { result } = renderHook(() =>
      useTiptapNextBeatCards({
        editor,
        editable: true,
        activeProjectPath: 'C:/books/p5b',
        isSandboxShowcase: false,
        rawAssetCards: [],
        mountedRef,
        readBaseline: () => ({
          baselineText: liveBaseline,
          selectionSnapshot: {
            text: '青石板',
            from: 5,
            to: 8,
            prefix: '雨点砸在',
            suffix: '上。',
          },
        }),
        clearInlinePreview: vi.fn(),
        flushChange: vi.fn(),
        triggerInlineAi,
        t: tZh,
      }),
    );

    await act(async () => {
      await result.current.request();
    });
    expect(result.current.popoverProps?.hookTitleById?.get('prom_letter')).toBe('染血信封的来历');

    // Unmodified doc -> valid selectionSnapshot is preserved and forwarded.
    act(() => {
      result.current.popoverProps?.onContinueWithCard(card);
    });
    expect(triggerInlineAi).toHaveBeenLastCalledWith(
      'continue',
      expect.objectContaining({ text: '青石板', from: 5, to: 8 }),
      expect.stringContaining('暗巷对峙'),
    );

    // Re-request, then user edits the document before clicking continue -> stale selectionSnapshot dropped.
    await act(async () => {
      await result.current.request();
    });
    liveBaseline = '用户改写了整段正文。';
    setText(liveBaseline);
    act(() => {
      result.current.popoverProps?.onContinueWithCard(card);
    });
    expect(triggerInlineAi).toHaveBeenLastCalledWith(
      'continue',
      undefined,
      expect.stringContaining('暗巷对峙'),
    );

    // Re-request and click scenario pivot -> forwards targetChapterId ('ch02').
    await act(async () => {
      await result.current.request();
    });
    act(() => {
      result.current.popoverProps?.onScenarioPivot?.(card);
    });
    const modal = useCocreationModalStore.getState();
    expect(modal.open).toBe(true);
    expect(modal.mode).toBe('scenario_pivot');
    expect(modal.targetChapterId).toBe('ch02');
  });
});

describe('P5B: DrawVariantsModal variantCount reset & merge icon hygiene', () => {
  beforeEach(() => {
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
      resolvedLocale: 'zh-CN',
      modelConfig: {
        keys: [
          {
            id: 'k1',
            name: 'Default',
            baseUrl: 'https://api.example.com',
            apiKey: 'sk-test',
            models: [{ id: 'gpt-test', alias: 'GPT Test', capability: 'text', enabled: true }],
          },
        ],
      } as never,
      novelChapters: [{ id: 'ch01', title: '第一章', file: 'chapters/ch01.md', order: 1 } as never],
    });
    vi.stubGlobal('closureDesktop', {
      agent: {
        runDrawVariants: vi.fn(),
        selectDrawVariant: vi.fn(),
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('resets variantCount cleanly when switching opening -> standard -> scenario_pivot', async () => {
    wrapUi(
      <DrawVariantsModal
        open
        onClose={vi.fn()}
        projectPath="C:/books/p5b"
        targetChapterId="ch01"
        initialMode="opening"
      />,
    );

    const countSelect = (await screen.findByTestId(
      'arena-variant-count-select',
    )) as HTMLSelectElement;
    expect(countSelect.value).toBe('5');

    fireEvent.change(countSelect, { target: { value: '8' } });
    expect(countSelect.value).toBe('8');

    fireEvent.click(screen.getByTestId('draw-mode-standard'));
    await waitFor(() => expect(screen.queryByTestId('arena-variant-count-select')).toBeNull());

    fireEvent.click(screen.getByTestId('draw-mode-scenario-pivot'));
    const nextSelect = (await screen.findByTestId(
      'arena-variant-count-select',
    )) as HTMLSelectElement;
    expect(nextSelect.value).toBe('3');
  });

  it('routes merge chain node icon through FluentIcon barrel instead of direct react-icons import', () => {
    expect(resolveChainNodeIcon('merge')).toEqual({ tier: 'barrel', name: 'merge' });
  });
});
