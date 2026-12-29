/** Regression: the normal WritingPage must reach the existing skeleton-registration
 * flow, including when a failed audit has paused a chapterless chain. Creation
 * never adopts that draft, resumes the chain or grants review approval. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveChapterIdForEpisode, type ClosureDesktopApi } from '@closure/shared-contracts';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { __clearAgentEventTracks, rememberSessionProject } from '../src/shared/store/agentEvents';

vi.mock('../src/shared/i18n/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    tOr: (_key: string, fallback: string) => fallback,
    tArray: () => [],
    ready: true,
  }),
  translate: (_locale: string, key: string) => key,
  detectSystemLocale: () => 'zh-CN',
  availableLocales: ['zh-CN', 'en-US'],
}));

import { WritingPage } from '../src/features/writing/WritingPage';

const PROJECT_PATH = '/virtual-writing/project-a';
const SECOND_PROJECT_PATH = '/virtual-writing/project-b';
const SKELETON = '---\norder: 0\n---\n\n# 未命名章节\n';
const FILES = [
  {
    name: 'chapters',
    path: '/chapters',
    isDir: true,
    children: [{ name: '第01章.md', path: '/chapters/第01章.md', isDir: false }],
  },
];
type StoreState = ReturnType<typeof useAppStore.getState>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function installApi() {
  const api = {
    fs: {
      createEntry: vi.fn(async () => true),
      writeFile: vi.fn(async () => true),
      readDirectory: vi.fn(async () => FILES),
      readFile: vi.fn(async () => SKELETON),
    },
    project: { syncChaptersMeta: vi.fn(async () => ({ ok: true })) },
    chapter: {
      chapterDerivationStatus: vi.fn(async () => ({ chapters: [] })),
      runChapterChain: vi.fn(),
      resumeChapterChain: vi.fn(),
    },
    setting: { applyAgentFieldPatch: vi.fn() },
    agent: { streamAgentMessage: vi.fn() },
  };
  window.closureDesktop = api as unknown as ClosureDesktopApi;
  return api;
}

function selectProject(path: string) {
  useAppStore.setState({
    currentProject: { projectId: path, name: 'Writing test', path, type: 'novel' },
  });
}

beforeEach(() => {
  useAppStore.setState({ currentProject: null });
  __clearAgentEventTracks();
  useToastStore.setState({ toasts: [] });
  selectProject(PROJECT_PATH);
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    novelChapters: [],
    creativeFields: { episode_outlines: [{ id: 'ep-001', index: 1, title: '雨夜无主表' }] },
    chainRunBySession: {},
    chainTimelineBySession: {},
    chainRunAnchorByProject: {},
    selectedChainSessionId: null,
    pausedReviewBySession: {},
    escalateFindingsBySession: {},
    pendingPatchBySession: {},
    writingPhase: 'run',
    writingView: 'run',
    chapterCandidate: null,
    chapterCandidateStatus: 'idle',
  } as Partial<StoreState>);
});

afterEach(() => {
  cleanup();
  useAppStore.setState({ currentProject: null });
  delete window.closureDesktop;
});

describe('normal WritingPage first-chapter registration', () => {
  it('creates a real empty skeleton, derives and persists chapter zero for a legal first episode indexed 1', async () => {
    const api = installApi();
    const episodes = useAppStore.getState().creativeFields.episode_outlines;
    render(<WritingPage />);
    fireEvent.click(screen.getByRole('button', { name: 'novelChapter.createFirstChapter' }));
    await waitFor(() => expect(useAppStore.getState().creatingFirstChapter).toBe(false));
    expect(api.fs.createEntry).toHaveBeenCalledExactlyOnceWith(
      `${PROJECT_PATH}/chapters/第01章.md`,
      false,
    );
    expect(api.fs.writeFile).toHaveBeenCalledExactlyOnceWith(
      `${PROJECT_PATH}/chapters/第01章.md`,
      SKELETON,
    );
    expect(api.project.syncChaptersMeta).toHaveBeenCalledWith(
      PROJECT_PATH,
      [expect.objectContaining({ id: '第01章', sort_order: 0, status: 'draft' })],
      expect.any(Array),
    );
    const chapters = useAppStore.getState().novelChapters;
    expect(
      resolveChapterIdForEpisode(
        episodes as { id: string; index: number }[],
        chapters.map((chapter) => ({ id: chapter.id, sort_order: chapter.sortOrder })),
        'ep-001',
      ),
    ).toBe('第01章');
    expect(useAppStore.getState().creativeFields.episode_outlines).toBe(episodes);
    expect(api.chapter.runChapterChain).not.toHaveBeenCalled();
    expect(api.agent.streamAgentMessage).not.toHaveBeenCalled();
  });

  it('offers creation beside a paused chain and preserves its draft, checkpoint display and review state', async () => {
    const api = installApi();
    const draft = {
      chapterId: 'unregistered',
      runId: 'writer-run',
      content: '未通过审核的原稿'.repeat(88),
    };
    const run = {
      sessionId: 'writer',
      runId: 'writer-run',
      status: 'paused',
      completedNodes: ['draft-writer-agent'],
      currentNodeId: 'multi-review-agent',
      errorNodeId: null,
      streamNodeId: null,
      streamRole: null,
      streamPhase: null,
      streamText: '',
      streaming: false,
      updatedAt: 1,
    };
    rememberSessionProject('writer', PROJECT_PATH);
    useAppStore.setState({
      chapterCandidate: draft,
      chapterCandidateStatus: 'failed',
      chapterCandidateError: 'reader-audit-parse-failure',
      chainRunBySession: { writer: run },
      chainRunAnchorByProject: { [PROJECT_PATH]: 'writer' },
    } as unknown as Partial<StoreState>);
    render(<WritingPage />);
    const review = useAppStore.getState().pausedReviewBySession;
    fireEvent.click(screen.getByRole('button', { name: 'novelChapter.createFirstChapter' }));
    await waitFor(() => expect(api.project.syncChaptersMeta).toHaveBeenCalled());
    expect(api.fs.writeFile).toHaveBeenCalledExactlyOnceWith(
      `${PROJECT_PATH}/chapters/第01章.md`,
      SKELETON,
    );
    expect(useAppStore.getState().chainRunBySession.writer).toBe(run);
    expect(useAppStore.getState().chainRunBySession.writer.status).toBe('paused');
    expect(useAppStore.getState().chapterCandidate).toBe(draft);
    expect(useAppStore.getState().chapterCandidateStatus).toBe('failed');
    expect(useAppStore.getState().chapterCandidateError).toBe('reader-audit-parse-failure');
    expect(useAppStore.getState().pausedReviewBySession).toBe(review);
    expect(api.chapter.resumeChapterChain).not.toHaveBeenCalled();
    expect(api.setting.applyAgentFieldPatch).not.toHaveBeenCalled();
    expect(api.chapter.runChapterChain).not.toHaveBeenCalled();
  });

  it.each(['create', 'write', 'derive', 'register'] as const)(
    'reports %s failure without claiming successful registration',
    async (stage) => {
      const api = installApi();
      if (stage === 'create') api.fs.createEntry.mockResolvedValue(false);
      if (stage === 'write') api.fs.writeFile.mockResolvedValue(false);
      if (stage === 'derive') api.fs.readDirectory.mockResolvedValue([]);
      if (stage === 'register') api.project.syncChaptersMeta.mockResolvedValue({ ok: false });
      render(<WritingPage />);
      fireEvent.click(screen.getByRole('button', { name: 'novelChapter.createFirstChapter' }));
      await waitFor(() =>
        expect(
          useToastStore
            .getState()
            .toasts.some(
              (toast) =>
                toast.message === 'novelChapter.createFirstFailed' && toast.level === 'error',
            ),
        ).toBe(true),
      );
      expect(useAppStore.getState().creatingFirstChapter).toBe(false);
      if (stage === 'create') expect(api.fs.writeFile).not.toHaveBeenCalled();
      if (stage !== 'register') expect(api.project.syncChaptersMeta).not.toHaveBeenCalled();
      if (stage === 'register') expect(useAppStore.getState().chaptersMetaPending).toBe(true);
      expect(api.chapter.resumeChapterChain).not.toHaveBeenCalled();
      expect(api.setting.applyAgentFieldPatch).not.toHaveBeenCalled();
    },
  );

  it('keeps one creation in flight across duplicate clicks and page remounts', async () => {
    const api = installApi();
    const create = deferred<boolean>();
    api.fs.createEntry.mockReturnValue(create.promise);
    const first = render(<WritingPage />);
    const button = screen.getByRole('button', { name: 'novelChapter.createFirstChapter' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(await useAppStore.getState().createFirstNovelChapter()).toEqual({ ok: false });
    first.unmount();
    render(<WritingPage />);
    expect(screen.getByRole('button', { name: 'novelChapter.createFirstChapter' })).toBeDisabled();
    await act(async () => {
      create.resolve(true);
    });
    await waitFor(() => expect(api.project.syncChaptersMeta).toHaveBeenCalledTimes(1));
    expect(api.fs.createEntry).toHaveBeenCalledTimes(1);
    expect(api.fs.writeFile).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'stops after project switch before writing, including return-to-same-path=%s',
    async (returnToSamePath) => {
      const api = installApi();
      const create = deferred<boolean>();
      api.fs.createEntry.mockReturnValue(create.promise);
      render(<WritingPage />);
      fireEvent.click(screen.getByRole('button', { name: 'novelChapter.createFirstChapter' }));
      act(() => {
        selectProject(SECOND_PROJECT_PATH);
        if (returnToSamePath) selectProject(PROJECT_PATH);
      });
      await act(async () => {
        create.resolve(true);
      });
      expect(api.fs.writeFile).not.toHaveBeenCalled();
      expect(api.project.syncChaptersMeta).not.toHaveBeenCalled();
      expect(useAppStore.getState().novelChapters).toEqual([]);
      expect(useAppStore.getState().creatingFirstChapter).toBe(false);
      expect(useToastStore.getState().toasts).toEqual([]);
    },
  );

  it('drops late disk derivation after a project switch without registering it into the new project', async () => {
    const api = installApi();
    const directory = deferred<typeof FILES>();
    api.fs.readDirectory.mockReturnValue(directory.promise);
    render(<WritingPage />);
    fireEvent.click(screen.getByRole('button', { name: 'novelChapter.createFirstChapter' }));
    await waitFor(() => expect(api.fs.readDirectory).toHaveBeenCalled());
    act(() => selectProject(SECOND_PROJECT_PATH));
    await act(async () => {
      directory.resolve(FILES);
    });
    expect(api.fs.writeFile).toHaveBeenCalledExactlyOnceWith(
      `${PROJECT_PATH}/chapters/第01章.md`,
      SKELETON,
    );
    expect(api.project.syncChaptersMeta).not.toHaveBeenCalled();
    expect(useAppStore.getState().novelChapters).toEqual([]);
    expect(useToastStore.getState().toasts).toEqual([]);
  });
});
