// @vitest-environment jsdom
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { createDefaultWritingRulesConfig } from '@closure/shared-contracts';
import { useAppStore } from '../src/shared/store/appStore';
import { canonicalProjectPath } from '../src/shared/store/canonicalProjectPath';
import { useCocreationModalStore } from '../src/features/cocreation/cocreationModalStore';
import {
  WritingCocreationToolbarSlot,
  openWritingCocreationSurface,
} from '../src/features/cocreation/WritingCocreationSlot';
import {
  AgentCocreationOverlays,
  openAgentCocreationModal,
} from '../src/features/cocreation/AgentCocreationSlot';
import {
  AuditRescueDrawer,
  buildLocalAuditRescueResult,
  extractProjectCustomBannedWords,
} from '../src/features/writing/AuditRescueDrawer';
import { ChapterRuleCapsuleBar } from '../src/features/writing/ChapterRuleCapsuleBar';
import { WritingPage } from '../src/features/writing/WritingPage';
import { useChapterAlignedReference } from '../src/features/writing/referenceDrawer/useChapterAlignedReference';

vi.mock('../src/features/cocreation/DrawVariantsModal', () => ({
  default: function MockDrawVariantsModal(props: {
    open: boolean;
    projectPath?: string;
    targetChapterId?: string;
    targetRelativePath?: string;
    initialMode?: string;
    onClose: () => void;
    onCommitted?: (writtenRelPath?: string) => void;
  }) {
    if (!props.open) return null;
    return (
      <div
        data-testid="singleton-draw-modal"
        data-project-path={props.projectPath ?? ''}
        data-chapter-id={props.targetChapterId ?? ''}
        data-rel-path={props.targetRelativePath ?? ''}
        data-mode={props.initialMode ?? ''}
      >
        <button
          type="button"
          data-testid="singleton-draw-commit"
          onClick={() => props.onCommitted?.(props.targetRelativePath ?? 'chapters/ch-1.md')}
        >
          commit
        </button>
        <button type="button" data-testid="singleton-draw-close" onClick={props.onClose}>
          close
        </button>
      </div>
    );
  },
}));

vi.mock('../src/features/writing/ChapterSwipeSwitcher', () => ({
  default: function MockChapterSwipeSwitcher(props: { refreshTick?: number }) {
    return (
      <div data-testid="mock-swipe-switcher" data-refresh-tick={String(props.refreshTick ?? 0)} />
    );
  },
}));

vi.mock('../src/features/cocreation/StyleLearningDrawer', () => ({
  default: function MockStyleLearningDrawer(props: { open: boolean }) {
    return props.open ? <div data-testid="mock-style-learning-drawer" /> : null;
  },
}));

function renderFluent(ui: React.ReactElement) {
  return render(<FluentProvider theme={webLightTheme}>{ui}</FluentProvider>);
}

const PROJECT_PATH = '/wr3-novel';
const CH1_PATH = '/wr3-novel/chapters/ch-1.md';

function seedWritingProject(customBannedWords: string[] = []) {
  const writingRules = createDefaultWritingRulesConfig({
    bookDistributionProfile: 'public_serialized',
    cameraDiscipline: {
      rhetoric: {
        projectCustomLexicon: customBannedWords,
      },
    },
  });
  const normProj = canonicalProjectPath(PROJECT_PATH);
  const reloadFile = vi.fn().mockResolvedValue(undefined);
  const saveFile = vi.fn().mockResolvedValue(true);
  const sendAgentMessage = vi.fn().mockResolvedValue(true);
  const presetDraft = vi.fn();
  const setAgentPanelOpen = vi.fn();
  const showSourceUpdates = vi.fn();

  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    currentProject: {
      projectId: 'proj-wr3',
      name: 'WR3 测试书',
      path: PROJECT_PATH,
      type: 'novel',
    },
  } as never);

  useAppStore.setState({
    novelChapters: [
      {
        id: 'ch-1',
        title: '第1章 旧钟楼',
        sortOrder: 0,
        status: 'draft',
        sections: [{ id: 's-1', title: '第1章', sortOrder: 0, contentFile: 'chapters/ch-1.md' }],
      },
    ],
    writingChapterId: 'ch-1',
    writingView: 'manuscript',
    activeFilePath: CH1_PATH,
    openFiles: [
      {
        id: 'file-ch-1',
        path: CH1_PATH,
        name: 'ch-1.md',
        kind: 'text',
        content: '雨夜里她低声说出禁忌暗语，随后窗外钟声响起。',
        savedContent: '雨夜里她低声说出禁忌暗语，随后窗外钟声响起。',
      },
    ],
    projectWritingRulesByPath: {
      [normProj]: writingRules,
    },
    creativeFields: {},
    chapterDerivationByChapter: {},
    chapterStorySyncDraftByChapter: {},
    staleChapters: [],
    reloadFile,
    saveFile,
    sendAgentMessage,
    presetDraft,
    setAgentPanelOpen,
    showSourceUpdates,
    loadChapterDerivationStatus: vi.fn().mockResolvedValue(undefined),
  } as never);

  return {
    reloadFile,
    saveFile,
    sendAgentMessage,
    presetDraft,
    setAgentPanelOpen,
    showSourceUpdates,
    writingRules,
  };
}

describe('Wave R3 Writing UX Convergence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    openWritingCocreationSurface('none');
    openAgentCocreationModal('none');
    useCocreationModalStore.setState({ swipeRefreshTick: 0 });
    (window as unknown as { closureDesktop?: Record<string, unknown> }).closureDesktop = {
      fs: {
        readFile: vi.fn().mockResolvedValue(null),
        writeFile: vi.fn().mockResolvedValue(undefined),
        readDirectory: vi.fn().mockResolvedValue([]),
      },
      chapter: {
        chapterDerivationStatus: vi.fn().mockResolvedValue({ chapters: [] }),
        listSwipes: vi.fn().mockResolvedValue({ swipes: [] }),
      },
      setting: {},
    };
  });

  afterEach(() => {
    openWritingCocreationSurface('none');
    openAgentCocreationModal('none');
    cleanup();
  });

  it('1. cocreationModalStore renders strictly ONE singleton DrawVariantsModal across both slots, transfers ownership on unmount, flushes dirty tabs, and bumps swipeRefreshTick + reloads openFiles from any entry', async () => {
    const { reloadFile } = seedWritingProject();
    const customFlush = vi.fn().mockResolvedValue(true);
    const unregFlush = useCocreationModalStore
      .getState()
      .registerFlushDirtyTabs('test-flush', customFlush);

    const { rerender } = renderFluent(
      <>
        <WritingCocreationToolbarSlot
          chapterId="ch-1"
          chapterTitle="第1章 旧钟楼"
          chapterOrder={1}
          chapterContentFile="chapters/ch-1.md"
          manuscriptPath={CH1_PATH}
          manuscriptText="正文草稿"
        />
        <AgentCocreationOverlays projectPath={PROJECT_PATH} sessionId="sess-1" />
      </>,
    );

    // Open from Agent entry while BOTH slots are mounted -> MUST mount strictly 1 modal instance
    act(() => {
      openAgentCocreationModal('draw');
    });
    const modals = await screen.findAllByTestId('singleton-draw-modal');
    expect(modals).toHaveLength(1);
    expect(modals[0]).toHaveAttribute('data-chapter-id', 'ch-1');
    expect(modals[0]).toHaveAttribute('data-rel-path', 'chapters/ch-1.md');

    // Adopting increments swipeRefreshTick (reflected in ChapterSwipeSwitcher) and reloads openFiles tab
    const tickBefore = useCocreationModalStore.getState().swipeRefreshTick;
    fireEvent.click(screen.getByTestId('singleton-draw-commit'));
    expect(useCocreationModalStore.getState().swipeRefreshTick).toBe(tickBefore + 1);
    expect(reloadFile).toHaveBeenCalledWith(CH1_PATH);
    await waitFor(() => {
      expect(screen.getByTestId('mock-swipe-switcher')).toHaveAttribute(
        'data-refresh-tick',
        String(tickBefore + 1),
      );
    });

    // Unmounting WritingCocreationToolbarSlot seamlessly transfers singleton ownership to AgentCocreationOverlays
    rerender(
      <FluentProvider theme={webLightTheme}>
        <AgentCocreationOverlays projectPath={PROJECT_PATH} sessionId="sess-1" />
      </FluentProvider>,
    );
    const transferredModals = await screen.findAllByTestId('singleton-draw-modal');
    expect(transferredModals).toHaveLength(1);

    // Opening with flush invokes registered flushDirtyTabs callback and supports 'opening' mode
    act(() => {
      useCocreationModalStore.getState().closeDrawModal();
    });
    const opened = await act(async () =>
      useCocreationModalStore.getState().openDrawModalAfterFlush({
        mode: 'opening',
        projectPath: PROJECT_PATH,
        targetChapterId: 'ch-1',
        targetRelativePath: 'chapters/ch-1.md',
        manuscriptPath: CH1_PATH,
      }),
    );
    expect(opened).toBe(true);
    expect(customFlush).toHaveBeenCalledWith(CH1_PATH);
    const openingModal = await screen.findByTestId('singleton-draw-modal');
    expect(openingModal).toHaveAttribute('data-mode', 'opening');

    // Commit from AgentCocreationOverlays still bumps swipeRefreshTick
    const tickBeforeAgentCommit = useCocreationModalStore.getState().swipeRefreshTick;
    fireEvent.click(screen.getByTestId('singleton-draw-commit'));
    expect(useCocreationModalStore.getState().swipeRefreshTick).toBe(tickBeforeAgentCommit + 1);

    unregFlush();
  });

  it('2. AuditRescueDrawer automatically merges writing-rules.json custom forbidden words into UI chips and scanning without breaking built-in 21-word redline substitution', async () => {
    const { writingRules } = seedWritingProject(['禁忌暗语', '滚烫', '禁忌暗语']);

    // Pure extraction deduplicates custom lexicon
    expect(extractProjectCustomBannedWords(writingRules)).toEqual(['禁忌暗语', '滚烫']);

    // Local scanner detects both custom forbidden word AND built-in 21-word redline term (deduplicated)
    const scanRes = buildLocalAuditRescueResult({
      chapterId: 'ch-1',
      manuscriptText: '她低声念出禁忌暗语。随后衣衫尽褪之间滚烫逼近。',
      projectBannedWords: ['禁忌暗语', '滚烫'],
      strictnessLevel: 'standard_platform',
    });
    expect(scanRes.anchors).toHaveLength(2);
    expect(scanRes.anchors[0]?.matchedTerms).toContain('禁忌暗语');
    expect(scanRes.anchors[1]?.matchedTerms).toEqual(['衣衫尽褪', '滚烫']);
    // Built-in 21-word substitution still generates dual candidates for the 2nd anchor
    const builtInCands = scanRes.candidates.filter((c) => c.spanId === scanRes.anchors[1]?.spanId);
    expect(builtInCands.length).toBeGreaterThanOrEqual(2);

    // Mounted AuditRescueDrawer reads custom words directly from projectWritingRulesByPath / reference
    function RescueHarness() {
      const ch = useAppStore((s) => s.novelChapters[0]);
      const reference = useChapterAlignedReference({
        activeChapter: ch as never,
        manuscriptPath: CH1_PATH,
        enabled: true,
      });
      return (
        <AuditRescueDrawer
          open
          onClose={vi.fn()}
          onSelectTab={vi.fn()}
          chapter={ch as never}
          manuscriptPath={CH1_PATH}
          reference={reference}
        />
      );
    }

    renderFluent(<RescueHarness />);
    const drawer = await screen.findByTestId('audit-rescue-drawer');
    const bannedStrip = within(drawer).getByTestId('audit-project-banned-words');
    expect(bannedStrip.querySelector('[data-project-banned-word="禁忌暗语"]')).not.toBeNull();
    expect(bannedStrip.querySelector('[data-project-banned-word="滚烫"]')).not.toBeNull();
    expect(within(drawer).getByTestId('audit-anchor-0')).toHaveTextContent('禁忌暗语');
  });

  it('3. ChapterRuleCapsuleBar removes duplicate Audit Rescue button; WritingPage converges topbar to 1 right-drawer toggle + 3-tab drawer (reference/rescue/review) and sidebar batch sync', async () => {
    const { sendAgentMessage, setAgentPanelOpen, showSourceUpdates } = seedWritingProject();

    renderFluent(<WritingPage />);

    // ChapterRuleCapsuleBar overflow menu must NOT contain the duplicate open-audit-rescue-btn
    fireEvent.click(screen.getByTestId('chapter-more-tools-trigger'));
    await screen.findByTestId('chapter-more-tools-menu');
    expect(screen.queryByTestId('open-audit-rescue-btn')).toBeNull();

    // Topbar has ONLY ONE right-drawer toggle and no redundant sources button
    expect(screen.getByTestId('toggle-reference-drawer-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('toggle-rescue-drawer-btn')).toBeNull();
    expect(screen.queryByTestId('writing-viewbar-sources-btn')).toBeNull();

    // Sidebar header exposes the single batch sources sync button
    fireEvent.click(screen.getByTestId('writing-chapters-batch-sync'));
    expect(showSourceUpdates).toHaveBeenCalledWith('batch', 'ch-1');

    // Unified 3-tab right drawer switches smoothly: Reference -> Rescue -> Chapter Review (E9 handoff)
    fireEvent.click(screen.getByTestId('toggle-reference-drawer-btn'));
    const refDrawer = screen.getByTestId('writing-reference-drawer');
    expect(refDrawer).toBeInTheDocument();
    expect(refDrawer.textContent).not.toContain('third_person_single');
    expect(refDrawer.textContent).not.toContain('medium_natural');
    expect(refDrawer.textContent).not.toContain('steady_advance');
    expect(refDrawer.textContent).not.toContain('concrete_image_freeze');

    fireEvent.click(screen.getByTestId('aux-drawer-tab-rescue'));
    await screen.findByTestId('audit-rescue-drawer');
    expect(screen.queryByTestId('writing-reference-drawer')).toBeNull();

    fireEvent.click(screen.getByTestId('aux-drawer-tab-review'));
    const reviewDrawer = await screen.findByTestId('chapter-review-drawer');
    expect(screen.queryByTestId('audit-rescue-drawer')).toBeNull();
    expect(reviewDrawer.textContent).not.toContain('third_person_single');
    expect(reviewDrawer.textContent).not.toContain('steady_advance');
    expect(reviewDrawer.textContent).not.toContain('concrete_image_freeze');
    expect(reviewDrawer.textContent).toContain('单主角贴身第三人称');
    expect(reviewDrawer.textContent).toContain('稳健层递推进');

    fireEvent.change(within(reviewDrawer).getByTestId('chapter-review-focus-input'), {
      target: { value: '核对中段节奏' },
    });
    await act(async () => {
      fireEvent.click(within(reviewDrawer).getByTestId('chapter-review-start-btn'));
    });
    expect(setAgentPanelOpen).toHaveBeenCalledWith(true);
    expect(sendAgentMessage).toHaveBeenCalledTimes(1);
    expect(sendAgentMessage.mock.calls[0]?.[0]).toContain('核对中段节奏');
  });

  it('4. ChapterRuleCapsuleBar standalone does not render open-audit-rescue-btn', () => {
    seedWritingProject();
    function StandaloneCapsule() {
      const ch = useAppStore((s) => s.novelChapters[0]);
      const reference = useChapterAlignedReference({
        activeChapter: ch as never,
        manuscriptPath: CH1_PATH,
        enabled: true,
      });
      return (
        <ChapterRuleCapsuleBar
          chapter={ch as never}
          manuscriptPath={CH1_PATH}
          reference={reference}
        />
      );
    }
    renderFluent(<StandaloneCapsule />);
    fireEvent.click(screen.getByTestId('chapter-more-tools-trigger'));
    expect(screen.getByTestId('chapter-more-tools-menu')).toBeInTheDocument();
    expect(screen.queryByTestId('open-audit-rescue-btn')).toBeNull();
  });

  it('5. AuditRescueDrawer disables review tab when only legacy onSwitchToReference is provided, and opening Draw via menu closes any open writing cocreation drawer', async () => {
    seedWritingProject();

    function LegacyRescueHarness() {
      const ch = useAppStore((s) => s.novelChapters[0]);
      const reference = useChapterAlignedReference({
        activeChapter: ch as never,
        manuscriptPath: CH1_PATH,
        enabled: true,
      });
      return (
        <>
          <AuditRescueDrawer
            open
            onClose={vi.fn()}
            onSwitchToReference={vi.fn()}
            chapter={ch as never}
            manuscriptPath={CH1_PATH}
            reference={reference}
          />
          <WritingCocreationToolbarSlot
            chapterId="ch-1"
            chapterTitle="第1章 旧钟楼"
            chapterOrder={1}
            chapterContentFile="chapters/ch-1.md"
            manuscriptPath={CH1_PATH}
            manuscriptText="正文草稿"
          />
        </>
      );
    }

    renderFluent(<LegacyRescueHarness />);
    const drawer = await screen.findByTestId('audit-rescue-drawer');
    expect(within(drawer).getByTestId('aux-drawer-tab-reference')).not.toBeDisabled();
    expect(within(drawer).getByTestId('aux-drawer-tab-review')).toBeDisabled();

    // Open style drawer first, then trigger Draw via menu item -> style drawer must collapse cleanly
    act(() => {
      openWritingCocreationSurface('style');
    });
    expect(await screen.findByTestId('mock-style-learning-drawer')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('writing-cocreation-menu-btn'));
    fireEvent.click(await screen.findByTestId('writing-cocreation-open-draw'));

    expect(await screen.findByTestId('singleton-draw-modal')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByTestId('mock-style-learning-drawer')).toBeNull();
    });
  });
});
