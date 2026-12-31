// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import type {
  GetDriftLedgerResult,
  ListDepictionExposureResult,
  UserPreferencesConfig,
} from '@closure/shared-contracts';
import { useAppStore } from '../src/shared/store/appStore';
import { useChapterReviewStore } from '../src/shared/store/chapterReviewStore';
import { WritingSettingsPage } from '../src/shared/components/settings/WritingSettingsPage';
import { PostWriteModeOverrideStrip } from '../src/features/writing/ChainSessionBar';
import { ChapterReviewDrawerPane } from '../src/features/writing/ChapterReviewDrawerPane';
import { DepictionAndDriftView } from '../src/features/bottom-panel/DepictionAndDriftView';
import { MacroDepictionDriftStrip } from '../src/features/macro-review/MacroDepictionDriftStrip';
import { resolveEffectivePostWriteModeForRun } from '../src/features/outline/episodeWritingBridge';

const wrap = (node: React.ReactElement) =>
  render(<FluentProvider theme={webLightTheme}>{node}</FluentProvider>);
const setBridge = (bridge: unknown) => {
  (window as unknown as { closureDesktop?: unknown }).closureDesktop = bridge;
};
const makeProject = (projectId: string, name: string, path: string, isSandboxShowcase = false) =>
  ({
    projectId,
    name,
    path,
    createdAt: '2026-12-01T00:00:00Z',
    isSandboxShowcase,
  }) as ReturnType<typeof useAppStore.getState>['currentProject'];

const makeExposureState = (cooledCount = 1): ListDepictionExposureResult => ({
  projectId: 'proj-1',
  allowAdult: false,
  totalChapters: 12,
  indexedChapters: 10,
  cooldownChapters: 4,
  totalItems: cooledCount,
  cooledDownCount: cooledCount,
  items:
    cooledCount > 0
      ? [
          {
            key: 'char-a:voice',
            entityId: 'char-a',
            entityName: '林晚',
            facetId: 'a1b2c3d4e5f6',
            facetKind: 'visualSignature',
            exposureCount: 4,
            cooledDown: true,
            freshnessState: 'fading',
            narrativeDistance: 1,
            lastChapterId: 'ch-05',
            lastChapterIndex: 1,
            chapterIndices: [1],
            chapterIds: ['ch-01'],
            lastExcerpt: '声音像隔着霜雪。',
            povTrack: 'main',
            inStoryTimeAnchor: 'D3',
            ratingScope: 'general',
            updatedAtMs: 1700000000000,
          },
        ]
      : [],
});

const makeDriftState = (entriesCount = 2): GetDriftLedgerResult => ({
  allowAdult: false,
  updatedAt: '2026-12-26T00:00:00Z',
  windowSize: 5,
  totalEntries: entriesCount,
  recentEntries:
    entriesCount > 0
      ? [
          {
            chapterId: 'ch-04',
            chapterIndex: 3,
            chapterTitle: '旧巷雨声',
            recordedAt: '2026-12-26T00:00:00Z',
            visibleChars: 3100,
            clauseMeanLength: 12.4,
            clauseMedianLength: 11.0,
            paragraphMeanLength: 64.2,
            singleSentenceRatio: 0.25,
            dialogueLineRatio: 0.34,
            punctuationPerKilo: { exclamation: 1.2, question: 2.3, ellipsis: 0.8, dash: 0.5 },
            burstinessCv: 0.62,
            mtld: 81.4,
            purpleProseRiskScore: 0.18,
            summaryTailRatio: 0.1,
          },
        ]
      : [],
  hasStyleCardBaseline: true,
  driftScore: entriesCount > 0 ? 0.42 : 0,
  status: entriesCount > 0 ? 'mild_drift' : 'aligned',
  baseline: null,
  windowAverages:
    entriesCount > 0
      ? {
          clauseMeanLength: 12.4,
          paragraphMeanLength: 64.2,
          dialogueLineRatio: 0.34,
          singleSentenceRatio: 0.25,
          burstinessCv: 0.62,
          mtld: 81.4,
          purpleProseRiskScore: 0.18,
        }
      : null,
  deltas: null,
  warnings: entriesCount > 0 ? ['近 5 章对白占比略低于基准'] : [],
});

describe('Wave 5B post-write mode, revision scope, depiction exposure & drift surfaces', () => {
  const originalClosureDesktop = (window as unknown as { closureDesktop?: unknown }).closureDesktop;

  beforeEach(() => {
    useChapterReviewStore.setState({
      postWriteModeOverride: null,
      revisionScopeBySession: {},
      pausedReviewBySession: {},
      compiledIntentBySession: {},
      reviewSelectionBySession: {},
      intentCompilingBySession: {},
      intentCompileErrorBySession: {},
      reviewResumingBySession: {},
      reviewResumeErrorBySession: {},
    });
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      defaultPostWriteMode: 'full_5axis',
      bottomPanelOpen: false,
      activeBottomTab: 'output',
      lintSubView: 'static',
      currentProject: makeProject('proj-1', '测试小说', 'C:/Projects/TestBook'),
    });
  });

  afterEach(() => {
    cleanup();
    setBridge(originalClosureDesktop);
    vi.restoreAllMocks();
  });

  it('persists defaultPostWriteMode in settingsSlice and toggles in WritingSettingsPage', () => {
    const savedSnapshots: UserPreferencesConfig[] = [];
    setBridge({
      settings: {
        saveUserPreferences: (prefs: UserPreferencesConfig) => {
          savedSnapshots.push(prefs);
          return Promise.resolve({ ok: true });
        },
      },
    });

    const setDefaultPostWriteMode = vi.fn((mode: 'full_5axis' | 'compact_budgeted') => {
      useAppStore.getState().setDefaultPostWriteMode(mode);
    });

    wrap(
      <WritingSettingsPage
        t={(k) => k}
        paragraphIndent={true}
        setParagraphIndent={vi.fn()}
        showWordCount={true}
        setShowWordCount={vi.fn()}
        autoSaveEnabled={true}
        setAutoSaveEnabled={vi.fn()}
        persistPreferences={vi.fn()}
        autoSaveInterval={1500}
        setAutoSaveInterval={vi.fn()}
        spellCheck={false}
        setSpellCheck={vi.fn()}
        wordCountGoal={0}
        setWordCountGoal={vi.fn()}
        defaultPostWriteMode="full_5axis"
        setDefaultPostWriteMode={setDefaultPostWriteMode}
      />,
    );

    fireEvent.click(screen.getByTestId('settings-post-write-mode-compact_budgeted'));
    expect(setDefaultPostWriteMode).toHaveBeenCalledWith('compact_budgeted');
    expect(useAppStore.getState().defaultPostWriteMode).toBe('compact_budgeted');
    expect(savedSnapshots.length).toBeGreaterThan(0);
    expect(savedSnapshots[savedSnapshots.length - 1]?.defaultPostWriteMode).toBe(
      'compact_budgeted',
    );
  });

  it('inherits global postWriteMode and allows per-run override without mutating global default', () => {
    useAppStore.setState({
      defaultPostWriteMode: 'full_5axis',
      creativeFields: {
        ...useAppStore.getState().creativeFields,
        creative_preferences: { post_write_depth: 'adaptive' },
      },
    });
    wrap(<PostWriteModeOverrideStrip />);

    const fullBtn = screen.getByTestId('writing-post-write-mode-full_5axis');
    const compactBtn = screen.getByTestId('writing-post-write-mode-compact_budgeted');
    expect(fullBtn.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(compactBtn);
    expect(useChapterReviewStore.getState().postWriteModeOverride).toBe('compact_budgeted');
    expect(useAppStore.getState().defaultPostWriteMode).toBe('full_5axis');
    expect(resolveEffectivePostWriteModeForRun()).toEqual({
      postWriteMode: 'compact_budgeted',
      lockedByProject: false,
    });
    expect(screen.getByTestId('writing-post-write-mode-reset')).toBeTruthy();

    fireEvent.click(screen.getByTestId('writing-post-write-mode-reset'));
    expect(useChapterReviewStore.getState().postWriteModeOverride).toBeNull();
    expect(resolveEffectivePostWriteModeForRun()).toEqual({
      postWriteMode: 'full_5axis',
      lockedByProject: false,
    });
  });

  it('locks postWriteMode strip to full_5axis when project post_write_depth is full', () => {
    useAppStore.setState({
      defaultPostWriteMode: 'compact_budgeted',
      creativeFields: {
        ...useAppStore.getState().creativeFields,
        creative_preferences: { post_write_depth: 'full' },
      },
    });
    useChapterReviewStore.getState().setPostWriteModeOverride('compact_budgeted');

    wrap(<PostWriteModeOverrideStrip />);

    const strip = screen.getByTestId('writing-post-write-mode-strip');
    expect(strip.getAttribute('data-locked-full')).toBe('true');
    expect(screen.getByTestId('writing-post-write-mode-locked')).toHaveTextContent(
      '本项目已锁定完整五轴同步',
    );
    expect(
      (screen.getByTestId('writing-post-write-mode-full_5axis') as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByTestId('writing-post-write-mode-compact_budgeted') as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(resolveEffectivePostWriteModeForRun()).toEqual({
      postWriteMode: 'full_5axis',
      lockedByProject: true,
    });
  });

  it('forwards per-run postWriteModeOverride through sendAgentMessage and omits it when inherited or project-locked full', async () => {
    const streamAgentMessage = vi.fn(async () => ({ status: 'completed' as const }));
    setBridge({ agent: { streamAgentMessage } });
    useAppStore.setState({
      agentSessionId: 'sess-pw-1',
      activeSessionRunning: false,
      agentViewReadonly: false,
      agentRunStates: {},
      creativeFields: {
        ...useAppStore.getState().creativeFields,
        creative_preferences: { post_write_depth: 'adaptive' },
      },
    });

    useChapterReviewStore.getState().setPostWriteModeOverride('compact_budgeted');
    expect(await useAppStore.getState().sendAgentMessage('写第一章')).toBe(true);
    expect(streamAgentMessage).toHaveBeenLastCalledWith({
      sessionId: 'sess-pw-1',
      content: '写第一章',
      attachments: [],
      postWriteMode: 'compact_budgeted',
    });

    useAppStore.setState({ activeSessionRunning: false, agentRunStates: {} });
    useChapterReviewStore.getState().setPostWriteModeOverride(null);
    expect(await useAppStore.getState().sendAgentMessage('写第二章')).toBe(true);
    expect(streamAgentMessage).toHaveBeenLastCalledWith({
      sessionId: 'sess-pw-1',
      content: '写第二章',
      attachments: [],
    });

    useAppStore.setState({
      activeSessionRunning: false,
      agentRunStates: {},
      creativeFields: {
        ...useAppStore.getState().creativeFields,
        creative_preferences: { post_write_depth: 'full' },
      },
    });
    useChapterReviewStore.getState().setPostWriteModeOverride('compact_budgeted');
    expect(await useAppStore.getState().sendAgentMessage('写第三章')).toBe(true);
    expect(streamAgentMessage).toHaveBeenLastCalledWith({
      sessionId: 'sess-pw-1',
      content: '写第三章',
      attachments: [],
    });
  });

  it('forwards writingPageSlice.chapterCheckpointProfile as checkpointProfileOverride through sendAgentMessage and omits autonomous/invalid values', async () => {
    const streamAgentMessage = vi.fn(async () => ({ status: 'completed' as const }));
    setBridge({ agent: { streamAgentMessage } });
    useChapterReviewStore.getState().setPostWriteModeOverride(null);
    const cases: Array<[string, string, Record<string, unknown>]> = [
      ['final_review', '写第一章', { checkpointProfileOverride: 'final_review' }],
      ['brief_and_final', '写第二章', { checkpointProfileOverride: 'brief_and_final' }],
      ['autonomous', '写第三章', {}],
      ['invalid_gear', '写第四章', {}],
    ];
    for (const [profile, content, extra] of cases) {
      useAppStore.setState({
        agentSessionId: 'sess-cp-ui-1',
        activeSessionRunning: false,
        agentViewReadonly: false,
        agentRunStates: {},
        chapterCheckpointProfile: profile as never,
      });
      expect(await useAppStore.getState().sendAgentMessage(content)).toBe(true);
      expect(streamAgentMessage).toHaveBeenLastCalledWith({
        sessionId: 'sess-cp-ui-1',
        content,
        attachments: [],
        ...extra,
      });
    }
    useAppStore.getState().setChapterCheckpointProfile('autonomous');
  });

  it('forwards revisionScope through compileIntent and reviewRedo IPC calls', async () => {
    const compileRevisionIntent = vi.fn(async (input: Record<string, unknown>) => ({
      intent: {
        change: { summary: '重塑结构' },
        lockedItems: [],
        rationale: { source: 'user-directive' as const, note: '作者要求' },
        provenance: { rawUserInstruction: '重写本章节奏', compilerNote: 'ok' },
        revisionScope:
          input.revisionScope === 'whole_chapter_reshape' ? 'whole_chapter_reshape' : 'surgical',
      },
    }));
    const resumeChapterChain = vi.fn(async () => ({
      status: 'completed' as const,
      runId: 'run-1',
      errors: [],
    }));
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      chapter: {
        compileRevisionIntent,
        resumeChapterChain,
      },
    };

    useChapterReviewStore.setState({
      pausedReviewBySession: {
        'sess-1': {
          type: 'chapter_review',
          stage: 'draft',
          chapterId: 'ch-01',
          chainRunId: 'run-1',
          resumeOptions: ['continue', 'redo', 'abort'],
          draftContent: '旧稿内容示例',
        },
      },
    });
    useChapterReviewStore.getState().setRevisionScope('sess-1', 'whole_chapter_reshape');

    await useChapterReviewStore.getState().compileIntent('重写本章节奏', 'sess-1', '旧稿内容示例', {
      text: '旧稿内容',
      from: 0,
      to: 4,
    });
    expect(compileRevisionIntent).toHaveBeenCalledWith(
      expect.objectContaining({ revisionScope: 'whole_chapter_reshape' }),
    );

    await useChapterReviewStore.getState().confirmRedoWithIntent('sess-1');
    expect(resumeChapterChain).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'redo',
        revisionScope: 'whole_chapter_reshape',
      }),
    );
  });

  it('renders depiction exposure table & drift ledger, supports manual release and reset', async () => {
    const listDepictionExposure = vi.fn(async () => makeExposureState(1));
    const resetDepictionExposure = vi.fn(async () => ({
      ok: true,
      deletedCount: 1,
      state: makeExposureState(0),
    }));
    const getDriftLedger = vi.fn(async () => makeDriftState(2));
    const resetDriftLedger = vi.fn(async () => ({
      ok: true,
      clearedCount: 2,
      state: makeDriftState(0),
    }));

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      world: {
        listDepictionExposure,
        resetDepictionExposure,
        getDriftLedger,
        resetDriftLedger,
      },
    };

    wrap(<DepictionAndDriftView />);

    await waitFor(() => {
      expect(screen.getByTestId('depiction-row-char-a:voice')).toBeTruthy();
      expect(screen.getByTestId('drift-row-ch-04')).toBeTruthy();
    });
    expect(screen.getByText('林晚')).toBeTruthy();
    expect(screen.getByText('第 1 章')).toBeTruthy();
    expect(screen.getByText(/外貌标志/)).toBeTruthy();
    expect(screen.getByText(/声音像隔着霜雪。/)).toBeTruthy();
    expect(screen.queryByText(/a1b2c3d4e5f6/)).toBeNull();
    expect(screen.getByText('轻度漂移')).toBeTruthy();

    fireEvent.click(screen.getByTestId('depiction-release-char-a:voice'));
    await waitFor(() => {
      expect(resetDepictionExposure).toHaveBeenCalledWith({
        projectPath: 'C:/Projects/TestBook',
        key: 'char-a:voice',
      });
      expect(screen.getByTestId('depiction-exposure-empty')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('drift-reset-btn'));
    await waitFor(() => {
      expect(resetDriftLedger).toHaveBeenCalledWith({
        projectPath: 'C:/Projects/TestBook',
      });
      expect(screen.getByTestId('drift-ledger-empty')).toBeTruthy();
    });
  });

  it('jumps from MacroDepictionDriftStrip to open bottom LintPanel on exposure view', async () => {
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      world: {
        listDepictionExposure: vi.fn(async () => makeExposureState(1)),
        getDriftLedger: vi.fn(async () => makeDriftState(2)),
      },
    };

    wrap(<MacroDepictionDriftStrip projectPath="C:/Projects/TestBook" />);

    await waitFor(() => {
      expect(screen.getByTestId('macro-exposure-drift-strip')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('macro-open-lint-exposure-btn'));
    const next = useAppStore.getState();
    expect(next.bottomPanelOpen).toBe(true);
    expect(next.activeBottomTab).toBe('lint');
    expect(next.lintSubView).toBe('exposure');
  });

  it('ignores stale async responses after switching projects in DepictionAndDriftView', async () => {
    let resolveFirstExposure!: (v: ListDepictionExposureResult) => void;
    let resolveFirstDrift!: (v: GetDriftLedgerResult) => void;
    const listDepictionExposure = vi.fn((input: { projectPath: string }) => {
      if (input.projectPath === 'C:/Projects/BookA') {
        return new Promise<ListDepictionExposureResult>((resolve) => {
          resolveFirstExposure = resolve;
        });
      }
      return Promise.resolve({
        ...makeExposureState(1),
        items: [
          {
            ...makeExposureState(1).items[0]!,
            key: 'book-b:item',
            entityName: '新项目主角',
          },
        ],
      });
    });
    const getDriftLedger = vi.fn((input: { projectPath: string }) => {
      if (input.projectPath === 'C:/Projects/BookA') {
        return new Promise<GetDriftLedgerResult>((resolve) => {
          resolveFirstDrift = resolve;
        });
      }
      return Promise.resolve(makeDriftState(0));
    });

    setBridge({ world: { listDepictionExposure, getDriftLedger } });
    useAppStore.setState({ currentProject: makeProject('proj-a', 'BookA', 'C:/Projects/BookA') });
    const { rerender } = wrap(<DepictionAndDriftView />);

    useAppStore.setState({ currentProject: makeProject('proj-b', 'BookB', 'C:/Projects/BookB') });
    rerender(
      <FluentProvider theme={webLightTheme}>
        <DepictionAndDriftView />
      </FluentProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('新项目主角')).toBeTruthy();
    });

    resolveFirstExposure({
      ...makeExposureState(1),
      items: [
        {
          ...makeExposureState(1).items[0]!,
          key: 'book-a:item',
          entityName: '旧项目角色',
        },
      ],
    });
    resolveFirstDrift(makeDriftState(1));

    await waitFor(() => {
      expect(screen.getByText('新项目主角')).toBeTruthy();
      expect(screen.queryByText('旧项目角色')).toBeNull();
    });
  });

  it('disables release and reset buttons in read-only sandbox project', async () => {
    useAppStore.setState({
      currentProject: makeProject('sandbox-00000', '只读示例', 'C:/Projects/00000', true),
    });
    setBridge({
      world: {
        listDepictionExposure: vi.fn(async () => makeExposureState(1)),
        resetDepictionExposure: vi.fn(),
        getDriftLedger: vi.fn(async () => makeDriftState(2)),
        resetDriftLedger: vi.fn(),
      },
    });

    wrap(<DepictionAndDriftView />);

    await waitFor(() => {
      expect(screen.getByTestId('lint-exposure-sandbox-notice')).toBeTruthy();
    });
    expect(
      (screen.getByTestId('depiction-release-char-a:voice') as HTMLButtonElement).disabled,
    ).toBe(true);
    expect((screen.getByTestId('depiction-reset-all-btn') as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((screen.getByTestId('drift-reset-btn') as HTMLButtonElement).disabled).toBe(true);
  });

  it('uses unified countManuscriptWords and opens lint tab from ChapterReviewDrawerPane', () => {
    useAppStore.setState({
      bottomPanelOpen: false,
      activeBottomTab: 'output',
      openFiles: [
        {
          path: 'C:/Projects/TestBook/chapters/ch-01.md',
          name: 'ch-01.md',
          kind: 'text',
          content: '---\ntitle: 第一章\n---\n\n# 标题\n\n雨夜灯火明亮，**石阶**微凉。',
          savedContent: '---\ntitle: 第一章\n---\n\n# 标题\n\n雨夜灯火明亮，**石阶**微凉。',
        },
      ],
    });
    wrap(
      <ChapterReviewDrawerPane
        open
        onClose={vi.fn()}
        onSelectTab={vi.fn()}
        chapter={{ id: 'ch-01', title: '第一章', sortOrder: 0, status: 'draft', sections: [] }}
        chapterTitle="第一章"
        manuscriptPath="C:/Projects/TestBook/chapters/ch-01.md"
        reference={
          {
            alignedCharacters: [],
            alignedLocations: [],
            alignedProps: [],
            effectiveRulesSummary: {
              povMode: 'third_limited',
              cameraDistance: 'close',
              eventSpeed: 'medium',
              endingDiscipline: 'hook',
            },
            unresolvedPromises: [],
            chapterSceneBriefs: [],
            activeVolumeGoal: null,
          } as never
        }
      />,
    );
    expect(screen.getByText('12 字')).toBeTruthy();
    fireEvent.click(screen.getByTestId('chapter-review-open-lint-btn'));
    expect(useAppStore.getState().bottomPanelOpen).toBe(true);
    expect(useAppStore.getState().activeBottomTab).toBe('lint');
  });
});
