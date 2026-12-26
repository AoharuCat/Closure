// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WORKBENCH_SOURCE_UPDATE_STAGES,
  type SourceUpdateCatalogRow,
} from '@closure/shared-contracts';

vi.hoisted(() => {
  (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {};
});

import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import { STALE_LEAVE_PROMPT_COOLDOWN_MS } from '../src/shared/store/chapterDerivationSlice';
import {
  __clearChainStreamState,
  hydrateChainModelProjection,
  type ChainRunState,
} from '../src/shared/store/chainStreamBuffer';
import { __clearAgentEventTracks } from '../src/shared/store/agentEvents';
import {
  canUpdateSourceRow,
  getCatalogStageState,
  useSourceUpdatesStore,
} from '../src/shared/store/sourceUpdatesStore';
import { WritingPausedRun } from '../src/features/writing/WritingPausedRun';
import { StaleChapterLeaveDialog } from '../src/features/writing/StaleChapterLeaveDialog';
import { ChainRunCard } from '../src/features/agent-panel/ChainRunCard';
import { InterruptedWorkBanner } from '../src/features/agent-panel/InterruptedWorkBanner';
import { AgentToolCard } from '../src/features/agent-panel/AgentToolCard';
import { SourceUpdatesWorkspace } from '../src/features/source-updates/SourceUpdatesWorkspace';
import { AuditRescueDrawer } from '../src/features/writing/AuditRescueDrawer';
import { WritingPage } from '../src/features/writing/WritingPage';

const PROJECT = {
  projectId: '00001',
  path: '/ws3-ws4-novel',
  name: 'WS3-WS4 Novel',
  type: 'novel' as const,
};

const CHAPTER_1 = {
  id: 'ch-1',
  title: '第一章 雨夜钟楼',
  sortOrder: 0,
  status: 'draft' as const,
  sections: [{ id: 'sec-1', sortOrder: 0, contentFile: 'chapters/ch-1.md' }],
};

const CHAPTER_2 = {
  id: 'ch-2',
  title: '第二章 黎明微光',
  sortOrder: 1,
  status: 'draft' as const,
  sections: [{ id: 'sec-2', sortOrder: 0, contentFile: 'chapters/ch-2.md' }],
};

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  cleanup();
  vi.clearAllMocks();
  __clearChainStreamState();
  __clearAgentEventTracks();
  useToastStore.setState({ toasts: [] });
  useModalStackStore.setState({ entries: [] });
  (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
    project: { watchProject: vi.fn(async () => {}), unwatchProject: vi.fn(async () => {}) },
    fs: {
      readFile: vi.fn(async () => '# 第一章 雨夜钟楼\n\n测试正文。'),
      writeFile: vi.fn(async () => true),
    },
    chapter: {
      chapterDerivationStatus: vi.fn(async () => ({ chapters: [] })),
      listStaleChapters: vi.fn(async () => []),
      reExtractChapter: vi.fn(async () => ({ ok: true })),
      resumeChapterChain: vi.fn(async () => ({ status: 'completed', errors: [] })),
    },
    agent: {
      getAgentSession: vi.fn(async () => null),
      streamAgentMessage: vi.fn(async () => ({ status: 'completed' })),
      recoverInterruptedWork: vi.fn(async () => ({
        ok: true,
        resumedIds: [],
        dismissedIds: [],
        failed: [],
      })),
      listAgentBgTasks: vi.fn(async () => ({ tasks: [] })),
    },
    setting: {},
  };
  useAppStore.setState({ currentProject: null } as never);
  useAppStore.setState({ currentProject: PROJECT, resolvedLocale: 'zh-CN' } as never);
  useAppStore.setState({
    activePage: 'writing',
    mainView: 'page',
    novelChapters: [CHAPTER_1, CHAPTER_2],
    writingChapterId: 'ch-1',
    writingView: 'manuscript',
    openFiles: [
      {
        id: 'tab-1',
        path: '/ws3-ws4-novel/chapters/ch-1.md',
        name: 'ch-1.md',
        content: '# 第一章 雨夜钟楼\n\n测试正文。',
        savedContent: '# 第一章 雨夜钟楼\n\n测试正文。',
        kind: 'text',
      },
    ],
    staleChapters: [],
    syncingStaleChapterIds: [],
    staleLeavePromptCooldownByChapter: {},
    staleColdStartNotifiedProjects: {},
    pendingStaleLeavePrompt: null,
    chapterDerivationByChapter: {},
    chapterReExtracting: {},
    pausedReviewBySession: {},
    escalateFindingsBySession: {},
    chainRunBySession: {},
    chainRunAnchorByProject: {},
    interruptedWorkItems: [],
    interruptedBannerDismissed: false,
    interruptedBannerDismissedByProject: {},
    interruptedRecoveryError: null,
    agentSessionId: 'sess-main',
    activeSessionRunning: false,
    sessionSwitching: false,
    agentViewReadonly: false,
  } as never);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  __clearChainStreamState();
  useAppStore.setState({ currentProject: null } as never);
});

describe('P2-2: WritingPausedRun pre-chapter episodeId & session-aborted distinction', () => {
  const pausedRun: ChainRunState = {
    sessionId: 'sess-main',
    runId: 'run-brief-1',
    status: 'paused',
    completedNodes: ['brief-compiler-node'],
    currentNodeId: 'brief-reviewer-node',
    errorNodeId: null,
    streamNodeId: null,
    streamRole: null,
    streamPhase: null,
    streamText: '',
    streaming: false,
    updatedAt: 1000,
  };

  it('renders actionable continue & revise-plan controls for brief stage with chapterId === "" and episodeId', async () => {
    (window.closureDesktop.agent.getAgentSession as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'sess-main',
      projectPath: PROJECT.path,
      status: 'idle',
      messages: [],
      currentChapterReview: {
        projectPath: PROJECT.path,
        sessionId: 'sess-main',
        runId: 'run-brief-1',
        revision: 1,
        snapshotHash: 'a'.repeat(64),
        at: 1000,
        chapterId: '',
        episodeId: 'ep-01',
        summary: {
          runId: 'run-brief-1',
          pausedStage: 'brief',
          briefContent: { chapterTitle: '雨夜序幕', goal: '建立核心悬念' },
        },
      },
      currentChapterReviewUnavailable: null,
    });
    useAppStore.setState({ chainRunBySession: { 'sess-main': pausedRun } } as never);

    render(<WritingPausedRun sessionId="sess-main" run={pausedRun} />);

    expect(await screen.findByTestId('writing-paused-brief-summary')).toHaveTextContent(
      '雨夜序幕 — 建立核心悬念',
    );
    expect(screen.queryByText(/当前检查点不可用/)).toBeNull();

    const feedbackInput = screen.getByTestId('writing-paused-brief-feedback-input');
    fireEvent.change(feedbackInput, { target: { value: '加强反转节奏' } });
    fireEvent.click(screen.getByTestId('writing-paused-brief-redo-btn'));

    await waitFor(() => {
      expect(window.closureDesktop.chapter.resumeChapterChain).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: PROJECT.path,
          sessionId: 'sess-main',
          expectedRunId: 'run-brief-1',
          action: 'redo',
          feedback: '加强反转节奏',
        }),
      );
    });
  });

  it('renders EscalateAdjudicationCard for planEscalate with chapterId === "" and episodeId', async () => {
    (window.closureDesktop.agent.getAgentSession as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'sess-main',
      projectPath: PROJECT.path,
      status: 'idle',
      messages: [],
      currentChapterReview: {
        projectPath: PROJECT.path,
        sessionId: 'sess-main',
        runId: 'run-brief-1',
        revision: 2,
        snapshotHash: 'b'.repeat(64),
        at: 1000,
        chapterId: '',
        episodeId: 'ep-01',
        summary: {
          runId: 'run-brief-1',
          escalatePause: true,
          planEscalate: {
            verdict: 'escalate',
            loopLabel: 'plan',
            summary: '需要确认动机冲突',
            findings: [
              {
                dimension: 'motivation',
                severity: 'hard',
                grounding: 'scene_goal',
                note: '主角动机与上集设定存在分歧',
              },
            ],
          },
        },
      },
      currentChapterReviewUnavailable: null,
    });
    useAppStore.setState({ chainRunBySession: { 'sess-main': pausedRun } } as never);

    render(<WritingPausedRun sessionId="sess-main" run={pausedRun} />);

    expect(await screen.findByText(/主角动机与上集设定存在分歧/)).toBeTruthy();
  });

  it('renders distinct session-aborted message instead of generic checkpoint-unavailable', async () => {
    (window.closureDesktop.agent.getAgentSession as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'sess-main',
      projectPath: PROJECT.path,
      status: 'aborted',
      messages: [],
      currentChapterReview: null,
      currentChapterReviewUnavailable: {
        projectPath: PROJECT.path,
        sessionId: 'sess-main',
        runId: 'run-brief-1',
        at: 1000,
        unavailableReason: 'session-aborted',
      },
    });
    useAppStore.setState({ chainRunBySession: { 'sess-main': pausedRun } } as never);

    render(<WritingPausedRun sessionId="sess-main" run={pausedRun} />);

    expect(await screen.findByText('原会话已中止')).toBeTruthy();
    expect(screen.getByText(/该会话已中止，无法恢复原运行/)).toBeTruthy();
    expect(screen.queryByText(/当前检查点不可用/)).toBeNull();
  });
});

describe('P2-3-a: cold-restart chainModelHistory checkpoint hydration & ChainRunCard', () => {
  it('hydrates completedNodes, completedNodeCount, totalNodeCount, failedNodeId, resumable and renders step 2 continue button', () => {
    const storeFace = {
      getState: () => useAppStore.getState(),
      setState: (partial: unknown) => useAppStore.setState(partial as never),
    };
    const hydrated = hydrateChainModelProjection(storeFace, 'sess-cold', PROJECT.path, [
      {
        projectPath: PROJECT.path,
        sessionId: 'sess-cold',
        runId: 'run-cold-1',
        status: 'error',
        updatedAt: 5000,
        modelSelections: [],
        modelFallbacks: [],
        completedNodes: ['brief-compiler-node'],
        completedNodeCount: 1,
        totalNodeCount: 23,
        failedNodeId: 'brief-reviewer-node',
        resumable: true,
        partialDraftSaved: false,
      },
    ]);
    expect(hydrated).toBe(true);

    const run = useAppStore.getState().chainRunBySession['sess-cold'];
    expect(run).toMatchObject({
      runId: 'run-cold-1',
      status: 'error',
      completedNodes: ['brief-compiler-node'],
      completedNodeCount: 1,
      totalNodeCount: 23,
      failedNodeId: 'brief-reviewer-node',
      errorNodeId: 'brief-reviewer-node',
      resumable: true,
      partialDraftSaved: false,
    });

    render(<ChainRunCard run={run} sessionId="sess-cold" />);
    expect(screen.getByText(/1\/23/)).toBeTruthy();
    expect(screen.getByText('继续写章（从第 2 步续跑）')).toBeTruthy();
    expect(screen.queryByText(/准备中/)).toBeNull();
  });
});

describe('P2-3-b: InterruptedWorkBanner discussion-mode authority-revoked handling', () => {
  it('switches to session and sends U4 discussion-mode continuation prompt when authority-revoked:discussion-mode returns', async () => {
    (
      window.closureDesktop.agent.recoverInterruptedWork as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      ok: false,
      resumedIds: [],
      dismissedIds: [],
      failed: [
        { id: 'chain:run-1', kind: 'chapter-chain', error: 'authority-revoked:discussion-mode' },
      ],
    });
    useAppStore.setState({
      agentSessionId: 'sess-main',
      chainRunBySession: {
        'sess-main': {
          sessionId: 'sess-main',
          runId: 'run-1',
          status: 'error',
          completedNodes: ['brief-compiler-node'],
          completedNodeCount: 1,
          currentNodeId: null,
          errorNodeId: 'brief-reviewer-node',
          streamNodeId: null,
          streamRole: null,
          streamPhase: null,
          streamText: '',
          streaming: false,
          updatedAt: 1000,
        },
      },
      interruptedWorkItems: [
        {
          id: 'chain:run-1',
          kind: 'chapter-chain',
          projectPath: PROJECT.path,
          sessionId: 'sess-main',
          title: '第一章写章链',
          updatedAt: 1000,
          resumable: true,
        },
      ],
    } as never);

    render(<InterruptedWorkBanner />);
    const recoverBtn = screen.getByText('一键复原继续跑').closest('button')!;
    fireEvent.click(recoverBtn);

    await waitFor(() => {
      expect(window.closureDesktop.agent.streamAgentMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'sess-main',
          content: '继续写章（从第 2 步续跑）',
        }),
      );
    });
  });

  it('keeps banner open and shows guidance toast when discussion-mode blocked chain has no sessionId', async () => {
    (
      window.closureDesktop.agent.recoverInterruptedWork as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      ok: false,
      resumedIds: [],
      dismissedIds: [],
      failed: [
        { id: 'chain:orphan-1', kind: 'chapter-chain', error: 'authority-revoked:discussion-mode' },
      ],
    });
    useAppStore.setState({
      interruptedWorkItems: [
        {
          id: 'chain:orphan-1',
          kind: 'chapter-chain',
          projectPath: PROJECT.path,
          title: '孤立写章链',
          updatedAt: 1000,
          resumable: true,
        },
      ],
    } as never);

    render(<InterruptedWorkBanner />);
    const recoverBtn = screen.getByText('一键复原继续跑').closest('button')!;
    fireEvent.click(recoverBtn);

    await waitFor(() => {
      const alerts = screen.getAllByRole('alert');
      expect(alerts.some((el) => el.textContent?.includes('当前会话处于讨论模式'))).toBe(true);
    });
    expect(useAppStore.getState().interruptedBannerDismissed).toBe(false);
    expect(useAppStore.getState().interruptedWorkItems).toHaveLength(1);
    expect(
      useToastStore
        .getState()
        .toasts.some((t) => t.level === 'warning' && t.message.includes('讨论模式')),
    ).toBe(true);
  });
});

describe('2A Three-Layer Anti-Forget UI Loop', () => {
  it('Layer 1: WritingPage explicitly shows primary sync button when open chapter is in staleChapters', async () => {
    (window.closureDesktop.chapter.listStaleChapters as ReturnType<typeof vi.fn>).mockResolvedValue(
      [
        {
          chapterId: 'ch-1',
          title: '第一章 雨夜钟楼',
          staleReasons: ['chapter-file-modified'],
          updatedAt: Date.now(),
        },
      ],
    );
    useAppStore.setState({
      staleChapters: [
        {
          chapterId: 'ch-1',
          title: '第一章 雨夜钟楼',
          staleReasons: ['chapter-file-modified'],
          updatedAt: Date.now(),
        },
      ],
    } as never);

    render(<WritingPage />);
    const syncBtn = await screen.findByTestId('writing-reextract-chapter-btn');
    expect(syncBtn).toBeTruthy();

    fireEvent.click(syncBtn);
    await waitFor(() => {
      expect(window.closureDesktop.chapter.reExtractChapter).toHaveBeenCalledWith({
        projectPath: PROJECT.path,
        chapterId: 'ch-1',
      });
    });
  });

  it('Layer 2: leave guard prompts via modalStackStore, respects 10-min cooldown on Later, and syncs before leaving on Sync', async () => {
    useAppStore.setState({
      staleChapters: [
        {
          chapterId: 'ch-1',
          title: '第一章 雨夜钟楼',
          staleReasons: ['manual-edit'],
          updatedAt: 1000,
        },
      ],
    } as never);

    render(<StaleChapterLeaveDialog />);

    const onProceedLater = vi.fn();
    act(() => {
      const immediate = useAppStore
        .getState()
        .guardStaleChapterLeave(onProceedLater, { targetPage: 'outline' });
      expect(immediate).toBe(false);
    });

    expect(await screen.findByTestId('stale-chapter-leave-dialog')).toBeTruthy();
    expect(
      useModalStackStore.getState().entries.some((e) => e.id === 'stale-chapter-leave-dialog'),
    ).toBe(true);
    expect(onProceedLater).not.toHaveBeenCalled();

    // Click "稍后再说（直接离开）" -> writes 10 min cooldown & proceeds
    fireEvent.click(screen.getByTestId('stale-leave-later-btn'));
    await waitFor(() => expect(onProceedLater).toHaveBeenCalledTimes(1));
    expect(useAppStore.getState().isStaleLeavePromptInCooldown('ch-1')).toBe(true);

    // Within 10 min cooldown -> proceeds immediately without re-prompting
    const onProceedCooldown = vi.fn();
    act(() => {
      const immediate = useAppStore
        .getState()
        .guardStaleChapterLeave(onProceedCooldown, { targetChapterId: 'ch-2' });
      expect(immediate).toBe(true);
    });
    expect(onProceedCooldown).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().pendingStaleLeavePrompt).toBeNull();

    // Expire cooldown -> prompts again, and clicking "立即同步并离开" calls reExtractChapter then proceeds
    useAppStore.setState({
      staleLeavePromptCooldownByChapter: {
        'ch-1': Date.now() - STALE_LEAVE_PROMPT_COOLDOWN_MS - 1,
      },
    } as never);
    const onProceedSync = vi.fn();
    act(() => {
      const immediate = useAppStore
        .getState()
        .guardStaleChapterLeave(onProceedSync, { targetPage: 'outline' });
      expect(immediate).toBe(false);
    });

    expect(await screen.findByTestId('stale-leave-sync-btn')).toBeTruthy();
    fireEvent.click(screen.getByTestId('stale-leave-sync-btn'));
    await waitFor(() => {
      expect(window.closureDesktop.chapter.reExtractChapter).toHaveBeenCalledWith({
        projectPath: PROJECT.path,
        chapterId: 'ch-1',
      });
      expect(onProceedSync).toHaveBeenCalledTimes(1);
    });
    expect(useAppStore.getState().isStaleLeavePromptInCooldown('ch-1')).toBe(false);
  });

  it('Layer 3: cold-restart refreshStaleChapters emits bottom-right Toast once per project with Sync + View actions and skips 00000 sandbox', async () => {
    const staleItems = [
      {
        chapterId: 'ch-1',
        title: '第一章 雨夜钟楼',
        staleReasons: ['manual-edit'],
        updatedAt: 1000,
      },
      {
        chapterId: 'ch-2',
        title: '第二章 黎明微光',
        staleReasons: ['rewrite_passage'],
        updatedAt: 2000,
      },
    ];
    (window.closureDesktop.chapter.listStaleChapters as ReturnType<typeof vi.fn>).mockResolvedValue(
      staleItems,
    );

    await useAppStore.getState().refreshStaleChapters(PROJECT.path, { notifyColdStart: true });
    // Second call for same project must NOT emit a duplicate toast
    await useAppStore.getState().refreshStaleChapters(PROJECT.path, { notifyColdStart: true });

    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]!.level).toBe('warning');
    expect(toasts[0]!.message).toContain('2');
    expect(toasts[0]!.action?.label).toBe('立即同步');
    expect(toasts[0]!.secondaryAction?.label).toBe('前往查看');

    // Trigger "前往查看" -> navigates to writing page and selects first stale chapter
    useAppStore.setState({ activePage: 'overview', writingChapterId: null } as never);
    toasts[0]!.secondaryAction!.onClick();
    expect(useAppStore.getState().activePage).toBe('writing');
    expect(useAppStore.getState().writingChapterId).toBe('ch-1');

    // Trigger "立即同步" -> sequentially re-extracts all stale chapters
    toasts[0]!.action!.onClick();
    await waitFor(() => {
      expect(window.closureDesktop.chapter.reExtractChapter).toHaveBeenCalledWith({
        projectPath: PROJECT.path,
        chapterId: 'ch-1',
      });
      expect(window.closureDesktop.chapter.reExtractChapter).toHaveBeenCalledWith({
        projectPath: PROJECT.path,
        chapterId: 'ch-2',
      });
    });

    // Sandbox 00000 must never emit cold-start stale toast
    useToastStore.setState({ toasts: [] });
    useAppStore.setState({
      currentProject: {
        projectId: '00000',
        path: '/sandbox',
        name: 'Sandbox',
        type: 'novel',
        isSandboxShowcase: true,
      },
    } as never);
    await useAppStore.getState().refreshStaleChapters('/sandbox', { notifyColdStart: true });
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });
});

describe('WS-4 UI alignment: 9-stage SourceUpdatesWorkspace, query_story channel badge, and AuditRescue manual intervention', () => {
  it('supports all 9 stages in canUpdateSourceRow and SourceUpdatesWorkspace checkboxes', () => {
    const work = { namespace: 'project' as const, registryId: '00001', workId: 'w1' };
    const hash = 'c'.repeat(64);
    const fullRow: SourceUpdateCatalogRow = {
      chapterId: 'ch-1',
      episodeId: 'ep-1',
      episodeIndex: 0,
      source: {
        work,
        domain: 'chapter-file',
        sourceId: 'ch-1',
        clock: 'chapter-file-sha',
        revision: hash,
      },
      sourceState: { status: 'current' },
      world: { status: 'current' },
      summary: { status: 'current' },
      index: { status: 'current' },
      promise: { status: 'stale' },
      arc: { status: 'current' },
      mention: { status: 'missing' },
      storySync: { status: 'stale' },
      atlas: { status: 'current' },
      worldSim: { status: 'stale' },
    };

    expect(getCatalogStageState(fullRow, 'story-sync')?.status).toBe('stale');
    expect(getCatalogStageState(fullRow, 'world-sim')?.status).toBe('stale');
    expect(canUpdateSourceRow(fullRow, ['story-sync'])).toBe(true);
    expect(canUpdateSourceRow(fullRow, ['world-sim'])).toBe(true);
    expect(canUpdateSourceRow(fullRow, ['atlas'])).toBe(false);

    (window.closureDesktop as Record<string, unknown>).system = {
      inspectSourceUpdates: vi.fn(async () => ({
        projectPath: PROJECT.path,
        work,
        checkedAtMs: 1,
        items: [fullRow],
      })),
      findNativeSourceUpdates: vi.fn(async () => ({ items: [] })),
      prepareNativeSourceUpdate: vi.fn(),
      readNativeSourceUpdate: vi.fn(),
      startNativeSourceUpdate: vi.fn(),
      cancelNativeSourceUpdate: vi.fn(),
      reconcileNativeSourceUpdate: vi.fn(),
    };
    useSourceUpdatesStore.setState({
      sourceUpdatesMode: 'batch',
      sourceUpdatesDetailOpen: true,
      sourceUpdatesChapterId: 'ch-1',
      sourceUpdatesRows: { 'ch-1': fullRow },
      sourceUpdatesStages: [...WORKBENCH_SOURCE_UPDATE_STAGES],
    } as never);

    render(<SourceUpdatesWorkspace />);
    const labels =
      '世界事件,章节摘要,检索索引,伏笔承诺,成长弧线,出场提及,故事同步,地图图集,世界推演';
    for (const label of labels.split(',')) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }
  });

  it('renders retrieval channel observability micro-badge and degraded diagnostics in AgentToolCard', () => {
    render(
      <AgentToolCard
        result={{
          toolName: 'query_story',
          output: '命中 3 条相关设定',
          metadata: {
            ok: true,
            count: 3,
            diagnostics: {
              channels: ['fts', 'sqlite-vec', 'sdk-nwm'],
              degradedReasons: ['rerank:disabled'],
            },
          },
        }}
      />,
    );

    // Wave 15 declutter: retrieval channels stay out of the collapsed tool card header
    expect(screen.queryByTestId('agent-tool-card-retrieval-badge')).toBeNull();

    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByTestId('agent-tool-card-retrieval-diag')).toHaveTextContent(
      '检索通道：FTS + 本地向量检索 + NWM',
    );
    expect(screen.getByTestId('agent-tool-card-retrieval-degraded')).toHaveTextContent(
      '降级：rerank:disabled',
    );
  });

  it('renders AuditRescueDrawer manual intervention notice when backend returns manualInterventionRequired without candidates', async () => {
    const chapterText = '夜风掠过窗台，他感到一阵灼热情绪涌上心头。';
    useAppStore.setState({
      openFiles: [
        {
          id: 'tab-1',
          path: '/ws3-ws4-novel/chapters/ch-1.md',
          name: 'ch-1.md',
          content: chapterText,
          savedContent: chapterText,
          kind: 'text',
        },
      ],
    } as never);
    (window.closureDesktop as Record<string, unknown>).setting.runAuditRescue = vi.fn(async () => ({
      chapterId: 'ch-1',
      anchors: [
        {
          spanId: 'anchor-1',
          startOffset: 0,
          endOffset: chapterText.length,
          originalText: chapterText,
          riskLevel: 'medium_review_risk',
          matchedTerms: ['灼热'],
        },
      ],
      candidates: [],
      preAuditUncutSnapshotSaved: true,
      manualInterventionRequired: true,
      manualInterventionNotice: '当前模型不可用，请检查模型配置后重试或手动修改。',
    }));

    render(
      <AuditRescueDrawer
        open
        onClose={vi.fn()}
        chapter={CHAPTER_1}
        manuscriptPath="/ws3-ws4-novel/chapters/ch-1.md"
        reference={
          {
            writingRules: { bookDistributionProfile: 'public_platform_clean' } as never,
            chapterInfo: null,
            dualTrackSanitizedActive: false,
          } as never
        }
      />,
    );

    const banner = await screen.findByTestId('audit-rescue-manual-intervention');
    expect(banner).toHaveTextContent('需要手动调整或重试');
    expect(banner).toHaveTextContent('当前模型不可用，请检查模型配置后重试或手动修改。');
    expect(screen.getByTestId('audit-rescue-manual-retry-btn')).toBeTruthy();
  });

  it('P2-11-a: shows non-execution generic hint (not discussionModeHint) for readonly/suggest authority revocation without chat fallback', async () => {
    const sendAgentMessage = vi.fn(async () => true);
    (window.closureDesktop as Record<string, unknown>).agent.recoverInterruptedWork = vi.fn(
      async () => ({
        resumedIds: [],
        dismissedIds: [],
        failed: [
          {
            id: 'item-chain-readonly',
            kind: 'chapter-chain',
            error: 'authority-revoked:readonly',
          },
        ],
      }),
    );

    useAppStore.setState({
      agentSessionId: 'sess-readonly',
      interruptedBannerDismissed: false,
      interruptedWorkItems: [
        {
          id: 'item-chain-readonly',
          kind: 'chapter-chain',
          projectPath: PROJECT.path,
          sessionId: 'sess-readonly',
          title: '写章链：雨夜钟楼',
          startedAt: Date.now() - 10_000,
          canResume: true,
        },
      ],
      sendAgentMessage,
    } as never);

    await act(async () => {
      await useAppStore.getState().recoverInterruptedWork('resume', ['item-chain-readonly']);
    });

    const state = useAppStore.getState();
    expect(state.interruptedBannerDismissed).toBe(false);
    expect(state.interruptedWorkItems.some((item) => item.id === 'item-chain-readonly')).toBe(true);
    expect(state.interruptedRecoveryError).toContain('非执行态');
    expect(state.interruptedRecoveryError).not.toContain('讨论模式');
    expect(sendAgentMessage).not.toHaveBeenCalled();
    expect(
      useToastStore.getState().toasts.some((toast) => toast.message.includes('非执行态')),
    ).toBe(true);
  });

  it('P2-11-b: guardStaleChapterLeave intercepts switching from writing page into files view and respects 10-min cooldown', async () => {
    useAppStore.setState({
      activePage: 'writing',
      mainView: 'page',
      writingChapterId: 'ch-1',
      staleChapters: [
        {
          chapterId: 'ch-1',
          episodeId: 'ep-1',
          title: '第一章 雨夜钟楼',
          staleReasons: ['manuscript-edited'],
          updatedAt: Date.now(),
        },
      ],
    } as never);

    render(<StaleChapterLeaveDialog />);

    const openFilesSpy = vi.fn();
    let allowed = false;
    await act(async () => {
      allowed = useAppStore
        .getState()
        .guardStaleChapterLeave(openFilesSpy, { targetMainView: 'files' });
    });
    expect(allowed).toBe(false);
    expect(openFilesSpy).not.toHaveBeenCalled();
    expect(await screen.findByTestId('stale-chapter-leave-dialog')).toBeTruthy();

    fireEvent.click(screen.getByTestId('stale-leave-later-btn'));
    await waitFor(() => {
      expect(openFilesSpy).toHaveBeenCalledTimes(1);
    });

    // Second transition to files view within 10-minute cooldown passes immediately
    const secondOpenFilesSpy = vi.fn();
    await act(async () => {
      allowed = useAppStore
        .getState()
        .guardStaleChapterLeave(secondOpenFilesSpy, { targetMainView: 'files' });
    });
    expect(allowed).toBe(true);
    expect(secondOpenFilesSpy).toHaveBeenCalledTimes(1);
  });

  it('BLOCKER-2 UI: treats not-applicable / disabled world-sim as settled and non-blocking in SourceUpdatesWorkspace', async () => {
    const rowWithDisabledWorldSim = {
      chapterId: 'ch-1',
      episodeId: 'ep-1',
      episodeIndex: 0,
      sourceState: { status: 'current' },
      world: { status: 'stale' },
      summary: { status: 'current' },
      index: { status: 'current' },
      promise: { status: 'current' },
      arc: { status: 'current' },
      mention: { status: 'current' },
      storySync: { status: 'current' },
      atlas: { status: 'current' },
      worldSim: { status: 'unavailable', reason: 'world-sim-disabled' },
    } as unknown as SourceUpdateCatalogRow;

    const allSettledRow = {
      ...rowWithDisabledWorldSim,
      world: { status: 'current' },
      worldSim: { status: 'not-applicable', reason: 'world-sim-disabled' },
    } as unknown as SourceUpdateCatalogRow;

    // Does NOT block one-click sync when another stage (world) is stale
    expect(canUpdateSourceRow(rowWithDisabledWorldSim, WORKBENCH_SOURCE_UPDATE_STAGES)).toBe(true);
    // Settled when all applicable stages are current and world-sim is not-applicable
    expect(canUpdateSourceRow(allSettledRow, WORKBENCH_SOURCE_UPDATE_STAGES)).toBe(false);

    useSourceUpdatesStore.setState({
      sourceUpdatesMode: 'detail',
      sourceUpdatesDetailOpen: true,
      sourceUpdatesChapterId: 'ch-1',
      sourceUpdatesRows: { 'ch-1': allSettledRow },
    } as never);

    render(<SourceUpdatesWorkspace />);
    const worldSimRow = await screen.findByText('世界推演');
    const worldSimContainer = worldSimRow.closest('[data-source-stage="world-sim"]');
    expect(worldSimContainer?.textContent).toContain('暂不适用');
  });
});
