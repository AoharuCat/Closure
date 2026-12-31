// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DeepInquiryDesktopApi,
  DeepReadingDetailResult,
  DeepReadingDocCandidate,
} from '@closure/shared-contracts';
import { DeepCreativeView } from '../src/features/deep-creative/DeepCreativeView';
import { DeepReadWorkspace } from '../src/features/deep-creative/v2/DeepReadWorkspace';
import {
  consumeDeepCreativeHandoff,
  dispatchDeepCreativeHandoff,
} from '../src/features/deep-creative/v2/deepCreativeHandoff';
import { matchImportedDocIds } from '../src/features/deep-creative/v2/useDeepReadDocsAndImport';
import { useAppStore } from '../src/shared/store/appStore';
import {
  ensureBoundChatSessionId,
  useDeepInquiryStore,
} from '../src/shared/store/deepInquiryStore';

if (typeof window !== 'undefined' && typeof window.ResizeObserver !== 'function') {
  Object.defineProperty(window, 'ResizeObserver', {
    value: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    configurable: true,
    writable: true,
  });
}

type DesktopMockWindow = Window & {
  closureDesktop: {
    deepInquiry: DeepInquiryDesktopApi;
    fs?: Record<string, ReturnType<typeof vi.fn>>;
    assets?: Record<string, ReturnType<typeof vi.fn>>;
    agent?: Record<string, ReturnType<typeof vi.fn>>;
  };
};

const PROJECT_PATH = '/proj/read-workspace';
const initialState = useAppStore.getState();

function makeDeferred<T>() {
  let resolve!: (val: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const makeAgentSession = (id: string) => ({
  id,
  agentName: 'writer',
  projectPath: PROJECT_PATH,
  status: 'idle',
  messages: [],
});

const makeTurn = (turnId: string, actionKind: string, notesMarkdown: string) => ({
  turnId,
  sessionId: 'read-1',
  actionKind,
  notesMarkdown,
  citations: [],
  createdAtMs: Date.now(),
});

const makeProject = (path: string, name: string, extra: Record<string, unknown> = {}) =>
  ({
    path,
    name,
    createdAt: '2026-11-12T00:00:00Z',
    updatedAt: '2026-11-12T00:00:00Z',
    ...extra,
  }) as never;

const makeDoc = (
  docId: string,
  title: string,
  relPath: string,
  extra: Partial<DeepReadingDocCandidate> = {},
): DeepReadingDocCandidate => ({
  docId,
  title,
  relPath,
  source: 'project_material',
  pageCount: 4,
  hasPhysicalPages: false,
  ...extra,
});

const makeDocCandidates = (): DeepReadingDocCandidate[] => [
  makeDoc('doc-salt-01', '盐铁论', 'materials/盐铁论.md', {
    pageCount: 120,
    hasPhysicalPages: true,
    materialId: 'mat-salt-01',
  }),
  makeDoc('inbox/notes.md', '对话灵感笔记', 'inbox/notes.md', { source: 'inbox' }),
];

const makePromotedRun = () => ({
  runId: 'inq-from-read',
  projectPath: PROJECT_PATH,
  slug: 'promoted-salt',
  mode: 'research' as const,
  title: '从精读笔记升舱：盐铁专营权力寻租推演',
  rootQuestion: '专营官署如何催生走私黑市？',
  genrePreset: 'niche-lore-archivist' as const,
  scalePreset: 'standard' as const,
  status: 'running' as const,
  currentPhase: 'plan' as const,
  dualLoopRound: 1,
  activeSistersCount: 2,
  unreadResults: 0,
  pendingAuthorDecisionCount: 0,
  tokensSettled: 12_000,
  unlimitedCeiling: true,
  leaseHealth: 'healthy' as const,
  artifactDirRelPath: 'research/promoted-salt',
  createdAtMs: Date.now(),
  updatedAtMs: Date.now(),
});

function makeReadingDetail(
  overrides: Partial<DeepReadingDetailResult> = {},
): DeepReadingDetailResult {
  return {
    ok: true,
    session: {
      sessionId: 'read-1',
      projectPath: PROJECT_PATH,
      slug: '20261112-salt-monopoly',
      title: '《盐铁论》精读拆解',
      docIds: ['doc-salt-01'],
      status: 'active',
      turnCount: 1,
      artifactDirRelPath: 'reading/20261112-salt-monopoly',
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_010_000,
    },
    outline: [
      { title: '本议第一', physicalPage: 5, printedPage: '1' },
      { title: '力耕第二', physicalPage: 14, printedPage: '10' },
    ],
    currentPageText: '文学曰：窃闻治人之道，防淫佚之原，广道德之端，抑末利而开仁义。',
    currentPhysicalPage: 5,
    currentPrintedPage: '1',
    turns: [
      {
        turnId: 'turn-1',
        sessionId: 'read-1',
        actionKind: 'overview',
        pageRangeLabel: '物理第 5 页 / 印刷第 1 页',
        physicalPage: 5,
        printedPage: '1',
        notesMarkdown: '### 全书鸟瞰\n\n核心冲突在于中央财政集权与豪强地方利益的拉锯。',
        citations: [],
        createdAtMs: 1_700_000_010_000,
      },
    ],
    ...overrides,
  };
}

describe('Stage 2 DeepReadWorkspace (/read) Behavior', () => {
  let mockBridge: DeepInquiryDesktopApi;

  beforeEach(() => {
    cleanup();
    useAppStore.setState(initialState, true);

    const detail = makeReadingDetail();
    const promotedRun = makePromotedRun();
    const emptyRunDetail = {
      ok: true,
      run: promotedRun,
      nodes: [],
      edges: [],
      cards: [],
      contradictions: [],
      divergenceOptions: [],
      consultations: [],
      steerReceipts: [],
      sources: [],
    };
    mockBridge = {
      createRun: vi.fn(),
      listRuns: vi.fn().mockResolvedValue({ ok: true, runs: [] }),
      getRunDetail: vi.fn().mockResolvedValue(emptyRunDetail),
      controlRun: vi.fn(),
      sendSteerMessage: vi.fn(),
      markSeen: vi.fn(),
      submitDecision: vi.fn(),
      consultCard: vi.fn(),
      promoteConsultation: vi.fn(),
      stageApplyPlan: vi.fn(),
      startReading: vi.fn().mockResolvedValue(detail),
      listReadingDocs: vi.fn().mockResolvedValue({ ok: true, docs: makeDocCandidates() }),
      syncReadingTurnToChat: vi.fn().mockResolvedValue({
        ok: true,
        notified: true,
        targetSessionId: 'chat-bound-1',
      }),
      runReadingAction: vi.fn().mockImplementation(async (input) =>
        makeReadingDetail({
          turns: [
            ...detail.turns,
            makeTurn(
              `turn-${input.actionKind}`,
              input.actionKind,
              `已执行动作：${input.actionKind}`,
            ),
          ],
        }),
      ),
      listReadingSessions: vi.fn().mockResolvedValue({ ok: true, sessions: [] }),
      getReadingDetail: vi.fn().mockImplementation(async ({ physicalPage }) =>
        makeReadingDetail({
          currentPhysicalPage: physicalPage ?? 5,
          currentPrintedPage: physicalPage === 14 ? '10' : '1',
          currentPageText:
            physicalPage === 14 ? '大夫曰：王者塞天财，禁关市。' : detail.currentPageText,
        }),
      ),
      promoteNoteToInquiry: vi.fn().mockResolvedValue({ ok: true, run: promotedRun }),
      dispatchCardBoard: vi.fn(),
      onEvent: vi.fn().mockReturnValue(() => {}),
    };

    const pickedFile = {
      filePath: 'C:/docs/new-paper.pdf',
      name: 'new-paper.pdf',
      grantId: 'grant-pdf-1',
    };
    const importedItem = {
      name: 'new-paper.pdf',
      relPath: 'materials/new-paper.pdf',
      materialId: 'mat-new-1',
      outcome: 'registered',
    };
    (window as unknown as DesktopMockWindow).closureDesktop = {
      deepInquiry: mockBridge,
      fs: { pickImportFiles: vi.fn().mockResolvedValue([pickedFile]) },
      assets: {
        listMaterials: vi.fn().mockResolvedValue([]),
        importMaterials: vi
          .fn()
          .mockResolvedValue({ ok: true, imported: [importedItem], rejected: [], failed: [] }),
      },
    };

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: makeProject(PROJECT_PATH, 'ReadProj', { projectId: 'proj-read-1' }),
    });
    useAppStore.setState({ agentSessionId: 'chat-bound-1' });
  });

  afterEach(() => {
    while (consumeDeepCreativeHandoff()) {
      /* drain */
    }
    cleanup();
  });

  it('starts a /read session, jumps physical/printed dual pages, triggers 8 reading actions, and promotes notes to Deep Inquiry', async () => {
    render(<DeepCreativeView onClose={vi.fn()} />);

    fireEvent.click(await screen.findByTestId('di-mode-read'));
    expect(await screen.findByTestId('di-deep-read-workspace')).toBeTruthy();
    expect(screen.queryByTestId('di-read-custom-doc-input')).toBeNull();
    expect(await screen.findByText('对话灵感笔记')).toBeTruthy();
    expect(screen.getByText('对话附件')).toBeTruthy();
    expect(screen.getByText('项目材料')).toBeTruthy();
    expect(screen.getByText('精读关注点（可选）')).toBeTruthy();

    fireEvent.click((await screen.findByText('盐铁论')).closest('button')!);
    fireEvent.click(screen.getByTestId('di-start-reading-btn'));
    expect(await screen.findByText(/窃闻治人之道/)).toBeTruthy();
    expect(mockBridge.startReading).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: PROJECT_PATH,
        docIds: ['doc-salt-01'],
        sourceSessionId: 'chat-bound-1',
      }),
    );
    expect(screen.getByTestId('di-read-page-trigger').textContent).toContain('P.5 / 1');
    expect(screen.queryByTestId('di-read-page-popover')).toBeNull();
    expect(screen.queryByTestId('di-read-compare-bar')).toBeNull();

    act(() => {
      useDeepInquiryStore.setState({
        diReadingDagGraph: {
          sessionId: 'read-1',
          turnCount: 1,
          forkCount: 0,
          compareCount: 0,
          rereadCount: 0,
          presupposeCount: 0,
          lenses: [],
          turns: [{ turnId: 'turn-1', derivesKind: 'linear', parentTurnIds: [] }],
          edges: [],
        } as never,
      });
    });
    const dagToggle = await screen.findByTestId('di-reading-dag-toggle');
    expect(dagToggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByTestId('di-reading-dag-stats').textContent).toBe('共 1 轮');
    expect(screen.queryByTestId('di-dag-compare-toggle-turn-1')).toBeNull();
    fireEvent.click(screen.getByTestId('di-turn-compare-turn-1'));
    expect(dagToggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('di-dag-compare-toggle-turn-1')).toBeTruthy();
    fireEvent.click(dagToggle);
    expect(dagToggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(screen.getByTestId('di-turn-compare-turn-1'));
    expect(dagToggle.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(screen.getByTestId('di-sync-turn-chat-turn-1'));
    await waitFor(() => {
      expect(mockBridge.syncReadingTurnToChat).toHaveBeenCalledWith({
        projectPath: PROJECT_PATH,
        sessionId: 'read-1',
        turnId: 'turn-1',
        sourceSessionId: 'chat-bound-1',
      });
    });
    expect(await screen.findByText('已同步')).toBeTruthy();

    fireEvent.click(screen.getByTestId('di-read-page-trigger'));
    expect(screen.getByText(/物理页：5/)).toBeTruthy();
    expect(screen.getByText(/书印页：1/)).toBeTruthy();
    fireEvent.change(screen.getByTestId('di-read-page-input'), { target: { value: '14' } });
    fireEvent.click(screen.getByTestId('di-read-jump-btn'));
    expect(await screen.findByText(/王者塞天财/)).toBeTruthy();

    fireEvent.click(screen.getByTestId('di-read-more-actions-btn'));
    for (const kind of 'overview reconstruct presuppose transform compare translate reread generate'.split(
      ' ',
    )) {
      expect(document.querySelector(`[data-read-action="${kind}"]`)).toBeTruthy();
    }
    fireEvent.click(document.querySelector('[data-read-action="compare"]') as HTMLButtonElement);
    expect(screen.getByTestId('di-read-compare-bar')).toBeTruthy();
    fireEvent.click(document.querySelector('[data-read-action="presuppose"]') as HTMLButtonElement);
    expect(await screen.findByText(/已执行动作：presuppose/)).toBeTruthy();

    fireEvent.click(screen.getByTestId('di-promote-note-turn-1'));
    await waitFor(() =>
      expect(mockBridge.promoteNoteToInquiry).toHaveBeenCalledWith({
        projectPath: PROJECT_PATH,
        sessionId: 'read-1',
        turnId: 'turn-1',
      }),
    );
    const detail = await screen.findByTestId('di-run-detail');
    expect(detail.textContent).toContain('从精读笔记升舱：盐铁专营权力寻租推演');
  });

  it('localizes reading error, retries last failed action, and clears lastRetryAction when switching reading session or project', async () => {
    const failedDetail = { ok: false as const, error: 'cli-acp-location-unsupported' };
    (mockBridge.runReadingAction as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(failedDetail)
      .mockResolvedValueOnce(
        makeReadingDetail({
          turns: [
            ...makeReadingDetail().turns,
            makeTurn('turn-retry-ok', 'presuppose', '重试成功'),
          ],
        }),
      );

    render(<DeepCreativeView onClose={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('di-mode-read'));
    fireEvent.click((await screen.findByText('盐铁论')).closest('button')!);
    fireEvent.click(screen.getByTestId('di-start-reading-btn'));
    expect(await screen.findByText(/窃闻治人之道/)).toBeTruthy();

    fireEvent.click(document.querySelector('[data-read-action="presuppose"]') as HTMLButtonElement);
    const retryBtn = await screen.findByTestId('di-read-retry-btn');
    expect(document.body.textContent).toContain('代理');
    expect(document.body.textContent).not.toContain('cli-acp-location-unsupported');

    fireEvent.click(retryBtn);
    expect(await screen.findByText(/重试成功/)).toBeTruthy();

    (mockBridge.runReadingAction as ReturnType<typeof vi.fn>).mockResolvedValueOnce(failedDetail);
    fireEvent.click(document.querySelector('[data-read-action="presuppose"]') as HTMLButtonElement);
    expect(await screen.findByTestId('di-read-retry-btn')).toBeTruthy();

    act(() => {
      useDeepInquiryStore.setState({
        diCurrentReadingId: 'read-2',
        diReadingError: 'cli-acp-location-unsupported',
      });
    });
    await waitFor(() => expect(screen.queryByTestId('di-read-retry-btn')).toBeNull());

    act(() => {
      useDeepInquiryStore.setState({ diCurrentReadingId: 'read-1', diReadingError: null });
    });
    (mockBridge.runReadingAction as ReturnType<typeof vi.fn>).mockResolvedValueOnce(failedDetail);
    fireEvent.click(document.querySelector('[data-read-action="presuppose"]') as HTMLButtonElement);
    expect(await screen.findByTestId('di-read-retry-btn')).toBeTruthy();

    act(() => {
      useAppStore.setState({
        currentProject: makeProject('/proj/other-read-workspace', 'OtherReadProj'),
      });
      useDeepInquiryStore.setState({ diReadingError: 'cli-acp-location-unsupported' });
    });
    await waitFor(() => expect(screen.queryByTestId('di-read-retry-btn')).toBeNull());
  });

  it('imports files via computer picker (grantIds) and drag-and-drop buffers, refreshing and auto-selecting imported doc', async () => {
    const win = window as unknown as DesktopMockWindow;
    (mockBridge.listReadingDocs as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ ok: true, docs: [] })
      .mockResolvedValue({
        ok: true,
        docs: [
          makeDoc('mat-new-1', 'new-paper', 'materials/new-paper.pdf', {
            pageCount: 12,
            hasPhysicalPages: true,
            materialId: 'mat-new-1',
          }),
        ],
      });

    render(<DeepCreativeView onClose={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('di-mode-read'));
    expect(await screen.findByTestId('di-read-empty-docs')).toBeTruthy();

    fireEvent.click(screen.getByTestId('di-read-pick-files-btn'));
    await waitFor(() => {
      expect(win.closureDesktop.fs?.pickImportFiles).toHaveBeenCalledTimes(1);
      expect(win.closureDesktop.assets?.importMaterials).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: 'project',
          projectId: 'proj-read-1',
          absolutePaths: ['grant-pdf-1'],
        }),
      );
    });
    const importedRow = await screen.findByText('new-paper');
    expect(importedRow.closest('button')?.getAttribute('aria-pressed')).toBe('true');

    const dropzone = screen.getByTestId('di-read-dropzone');
    const file = new File(['hello deep read'], 'dropped-note.md', { type: 'text/markdown' });
    fireEvent.drop(dropzone, { dataTransfer: { files: [file] } });
    await waitFor(() => {
      expect(win.closureDesktop.assets?.importMaterials).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: 'project',
          buffers: [expect.objectContaining({ name: 'dropped-note.md' })],
        }),
      );
    });
  });

  it('blocks file picker and dropzone imports in 00000 sandbox showcase mode', async () => {
    const win = window as unknown as DesktopMockWindow;
    useAppStore.setState({
      currentProject: makeProject(PROJECT_PATH, 'Showcase', {
        projectId: '00000',
        isSandboxShowcase: true,
      }),
    });
    render(<DeepCreativeView onClose={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('di-mode-read'));
    fireEvent.click(await screen.findByTestId('di-read-pick-files-btn'));
    fireEvent.drop(screen.getByTestId('di-read-dropzone'), {
      dataTransfer: { files: [new File(['x'], 'x.md', { type: 'text/markdown' })] },
    });
    expect(win.closureDesktop.fs?.pickImportFiles).not.toHaveBeenCalled();
    expect(win.closureDesktop.assets?.importMaterials).not.toHaveBeenCalled();
  });

  it('matches real backend material doc shapes and binds a chat session without triggering Drafts drawer', async () => {
    const matched = matchImportedDocIds(
      [makeDoc('mat:new-paper', 'new-paper.md', 'materials/new-paper.md', { pageCount: 3 })],
      {
        ok: true,
        imported: [
          {
            name: 'new-paper.md',
            relPath: 'new-paper.md',
            materialId: null,
            outcome: 'registered',
          },
        ],
        rejected: [],
        failed: [],
      },
    );
    expect(matched).toEqual(['mat:new-paper']);

    const createAgentSession = vi.fn().mockResolvedValue(makeAgentSession('chat-auto-1'));
    const renameAgentSession = vi.fn().mockResolvedValue({ ok: true });
    (window as unknown as DesktopMockWindow).closureDesktop = {
      deepInquiry: mockBridge,
      agent: {
        createAgentSession,
        renameAgentSession,
        listAgentSessions: vi.fn().mockResolvedValue([]),
      },
    };
    useAppStore.setState({ agentSessionId: null, workbenchDraftCreateRequest: null });

    const createdId = await ensureBoundChatSessionId('共读《盐铁论》');
    expect(createdId).toBe('chat-auto-1');
    expect(createAgentSession).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().agentSessionId).toBe('chat-auto-1');
    expect(useAppStore.getState().workbenchDraftCreateRequest).toBeNull();
    expect(renameAgentSession).toHaveBeenCalledWith('chat-auto-1', '共读《盐铁论》', PROJECT_PATH);

    const delayed = makeDeferred<unknown>();
    createAgentSession.mockImplementationOnce(() => delayed.promise);
    renameAgentSession.mockClear();
    useAppStore.setState({ agentSessionId: null });
    const inflight = ensureBoundChatSessionId('Project A Title');
    useAppStore.setState({
      currentProject: makeProject('/proj/switched-b', 'ProjB', { projectId: 'proj-b' }),
    });
    delayed.resolve(makeAgentSession('chat-stale-a'));
    expect(await inflight).toBeUndefined();
    expect(renameAgentSession).not.toHaveBeenCalled();
  });

  it('preserves cold-mount deep_read_dag handoff and initial seed props on mount, then clears handoff, selection, prompt, and listedDocs on project switch', async () => {
    const projBDocs = makeDeferred<{ ok: true; docs: DeepReadingDocCandidate[] }>();
    (mockBridge.listReadingDocs as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ ok: true, docs: makeDocCandidates() })
      .mockImplementationOnce(() => projBDocs.promise);

    dispatchDeepCreativeHandoff({
      target: 'deep_read_dag',
      materialId: 'doc-salt-01',
      materialTitle: '盐铁论',
      prompt: '梳理盐铁专营的财政矛盾',
      sourceLabel: '深度推演提案',
    });

    render(<DeepReadWorkspace />);

    const banner = await screen.findByTestId('di-read-handoff-banner');
    expect(banner.textContent).toContain('深度推演提案');
    expect(banner.textContent).toContain('盐铁论');
    expect((screen.getByTestId('di-read-focus-prompt') as HTMLTextAreaElement).value).toBe(
      '梳理盐铁专营的财政矛盾',
    );
    const saltBtn = (await screen.findByText('盐铁论')).closest('button');
    expect(saltBtn?.getAttribute('aria-pressed')).toBe('true');
    expect((screen.getByTestId('di-start-reading-btn') as HTMLButtonElement).disabled).toBe(false);

    act(() => {
      useAppStore.setState({
        currentProject: makeProject('/proj/read-workspace-b', 'ReadProjB', {
          projectId: 'proj-read-b',
        }),
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId('di-read-handoff-banner')).toBeNull();
      expect((screen.getByTestId('di-read-focus-prompt') as HTMLTextAreaElement).value).toBe('');
      expect((screen.getByTestId('di-start-reading-btn') as HTMLButtonElement).disabled).toBe(true);
      expect(screen.queryByText('盐铁论')).toBeNull();
      expect(screen.queryByText('对话灵感笔记')).toBeNull();
    });

    await act(async () => {
      projBDocs.resolve({
        ok: true,
        docs: [makeDoc('doc-salt-01', '项目B资料', 'materials/proj-b.md', { pageCount: 6 })],
      });
    });
    expect(
      (await screen.findByText('项目B资料')).closest('button')?.getAttribute('aria-pressed'),
    ).toBe('false');

    cleanup();
    (mockBridge.listReadingDocs as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      docs: makeDocCandidates(),
    });
    render(
      <DeepReadWorkspace initialDocIds={['doc-salt-01']} initialFocusPrompt="从推演带入的问题" />,
    );
    expect((screen.getByTestId('di-read-focus-prompt') as HTMLTextAreaElement).value).toBe(
      '从推演带入的问题',
    );
    expect(
      (await screen.findByText('盐铁论')).closest('button')?.getAttribute('aria-pressed'),
    ).toBe('true');
  });
});
