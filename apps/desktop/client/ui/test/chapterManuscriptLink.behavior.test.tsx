import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SourceDetailsInput, SourceDetailsResult, SourceRef } from '@closure/shared-contracts';
import { AgentToolCard } from '../src/features/agent-panel/AgentToolCard';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import type { AgentMessage } from '../src/shared/store/agentSlice';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { returnFromManuscriptInspection } from '../src/features/writing/manuscriptInspection';

const project = { projectId: '00001', path: '/project-a', name: 'A', type: 'novel' as const };
const chapter = {
  id: 'chapter-1',
  title: 'First',
  sortOrder: 1,
  status: 'draft' as const,
  sections: [{ id: 'section-1', sortOrder: 1, contentFile: 'chapters/chapter-1.md' }],
};
const ref: SourceRef = {
  work: { namespace: 'project', registryId: '00001', workId: 'work-a' },
  domain: 'chapter-file',
  sourceId: chapter.id,
  clock: 'chapter-file-sha',
  revision: 'a'.repeat(64),
  locator: { kind: 'chapter-file', key: 'chapters/chapter-1.md' },
};
const detailsSpy = vi.fn<(input: SourceDetailsInput) => Promise<SourceDetailsResult>>();
const readFileSpy = vi.fn<() => Promise<string | null>>();
function projection(): SourceDetailsResult {
  return {
    projectPath: project.path,
    work: ref.work as SourceDetailsResult['work'],
    checkedAtMs: 1,
    items: [
      {
        expected: ref,
        qualification: { status: 'current', expected: ref, observed: ref, checkedAtMs: 1 },
      },
    ],
  };
}
function result(over: Record<string, unknown> = {}) {
  return {
    toolName: 'write_chapter',
    output: 'Real saved body.',
    metadata: {
      type: 'workbench-chapter-landed',
      applied: true,
      chapterId: chapter.id,
      relativePath: chapter.sections[0]!.contentFile,
      sourceObservations: [ref],
      nativeLeafDisposition: {
        status: 'confirmed',
        evidence: {
          kind: 'native-chapter-source-mutation',
          version: 1,
          operation: {
            projectPath: project.path,
            sessionId: 'original',
            originalRequestId: 'original#1',
          },
        },
      },
      ...over,
    },
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}
function click() {
  fireEvent.click(screen.getByRole('button', { name: '查看当前稿件' }));
}
beforeEach(() => {
  vi.resetAllMocks();
  useAppStore.setState({ currentProject: project, resolvedLocale: 'zh-CN' });
  useAppStore.setState({
    novelChapters: [chapter],
    openFiles: [],
    activePage: 'overview',
    mainView: 'page',
    writingChapterId: null,
    agentPanelOpen: true,
    activeSessionRunning: false,
    agentRunStates: {},
    agentSessionId: 'session-1',
  });
  useToastStore.setState({ toasts: [] });
  detailsSpy.mockResolvedValue(projection());
  readFileSpy.mockResolvedValue('Saved manuscript.');
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    value: { system: { readSourceLifecycleDetails: detailsSpy }, fs: { readFile: readFileSpy } },
  });
});

/** Review regression: a slow saved-file link must not overrule later user navigation. */
describe('saved manuscript pending navigation and return generations', () => {
  beforeEach(() => {
    useAppStore.setState({ activeFilePath: null });
  });
  it.each(['page', 'page-aba', 'view', 'view-aba', 'file', 'file-aba'])(
    'retires pending saved qualification after %s navigation',
    async (action) => {
      const pending = deferred<SourceDetailsResult>();
      detailsSpy.mockReturnValueOnce(pending.promise);
      render(<AgentToolCard result={result()} />);
      click();
      act(() => {
        if (action.startsWith('page')) {
          useAppStore.getState().setActivePage('outline');
          if (action.endsWith('aba')) useAppStore.getState().setActivePage('overview');
        }
        if (action.startsWith('view')) {
          useAppStore.getState().setMainView('files');
          if (action.endsWith('aba')) useAppStore.getState().setMainView('page');
        }
        if (action.startsWith('file')) {
          useAppStore.setState({ activeFilePath: '/other.md' });
          if (action.endsWith('aba')) useAppStore.setState({ activeFilePath: null });
        }
      });
      const page = useAppStore.getState().activePage,
        view = useAppStore.getState().mainView;
      await act(async () => {
        pending.resolve(projection());
      });
      expect(useAppStore.getState().activePage).toBe(page);
      expect(useAppStore.getState().mainView).toBe(view);
      expect(useAppStore.getState().savedManuscriptReturn).toBeNull();
      expect(readFileSpy).not.toHaveBeenCalled();
    },
  );
  it('retires page A→B→A while the actual saved-file read is pending', async () => {
    const pending = deferred<string | null>();
    readFileSpy.mockReturnValueOnce(pending.promise);
    render(<AgentToolCard result={result()} />);
    click();
    await waitFor(() => expect(readFileSpy).toHaveBeenCalledTimes(1));
    act(() => {
      useAppStore.getState().setActivePage('outline');
      useAppStore.getState().setActivePage('overview');
    });
    await act(async () => {
      pending.resolve('Late saved file');
    });
    expect(useAppStore.getState().activePage).toBe('overview');
    expect(useAppStore.getState().openFiles).toHaveLength(0);
  });
  it('rejects a superseded saved return without clearing its selected bookmark', async () => {
    render(<AgentToolCard result={result()} />);
    click();
    await waitFor(() => expect(useAppStore.getState().savedManuscriptReturn).not.toBeNull());
    const selection = useAppStore.getState().savedManuscriptReturn!;
    act(() => {
      useAppStore.getState().requestManuscriptInspection();
    });
    expect(returnFromManuscriptInspection(selection)).toBe(false);
    expect(useAppStore.getState().savedManuscriptReturn).toBe(selection);
    expect(useAppStore.getState().activePage).toBe('writing');
  });
});
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'closureDesktop');
});

describe('confirmed manuscript navigation from the real workbench card', () => {
  it('stays in conversation until clicked, then qualifies the source and reuses the existing writing page', async () => {
    const { container } = render(<AgentToolCard result={result()} />);
    expect(container.querySelector('button button')).toBeNull();
    expect(useAppStore.getState().activePage).toBe('overview');
    expect(detailsSpy).not.toHaveBeenCalled();
    expect(readFileSpy).not.toHaveBeenCalled();
    click();
    await waitFor(() => expect(useAppStore.getState().writingChapterId).toBe(chapter.id));
    expect(detailsSpy).toHaveBeenCalledExactlyOnceWith({ projectPath: project.path, refs: [ref] });
    expect(useAppStore.getState().activePage).toBe('writing');
    expect(useAppStore.getState().writingView).toBe('manuscript');
    expect(useAppStore.getState().openFiles[0]?.content).toBe('Saved manuscript.');
    const bookmark = useAppStore.getState().savedManuscriptReturn;
    expect(bookmark?.target).toMatchObject({
      projectPath: project.path,
      projectId: project.projectId,
      chapterId: chapter.id,
      sessionId: 'session-1',
    });
    expect(bookmark && 'runId' in bookmark.target).toBe(false);
    act(() => {
      expect(returnFromManuscriptInspection(bookmark!)).toBe(true);
    });
    expect(useAppStore.getState().activePage).toBe('overview');
    expect(useAppStore.getState().openFiles[0]?.content).toBe('Saved manuscript.');
  });

  it('preserves a dirty open manuscript without a disk reread', async () => {
    useAppStore.getState().openFile('/project-a/chapters/chapter-1.md', 'chapter-1.md', 'old');
    useAppStore
      .getState()
      .updateFileContent('/project-a/chapters/chapter-1.md', 'Unsaved author text.');
    render(<AgentToolCard result={result()} />);
    click();
    await waitFor(() => expect(useAppStore.getState().writingChapterId).toBe(chapter.id));
    expect(readFileSpy).not.toHaveBeenCalled();
    expect(useAppStore.getState().openFiles[0]).toMatchObject({
      content: 'Unsaved author text.',
      savedContent: 'old',
    });
    expect(useAppStore.getState().hasDirtyFiles()).toBe(true);
  });

  it.each([
    { type: 'workbench-chapter-draft' },
    { nativeLeafDisposition: { status: 'unknown' } },
    { sourceObservations: [] },
    { relativePath: '../outside.md' },
    { sourceObservations: [{ ...ref, work: { ...ref.work, registryId: '00002' } }] },
    {
      nativeLeafDisposition: {
        status: 'confirmed',
        evidence: {
          kind: 'native-chapter-source-mutation',
          operation: { projectPath: '/foreign' },
        },
      },
    },
  ])('does not offer a guessed target from incomplete, foreign or unsaved metadata', (over) => {
    render(<AgentToolCard result={result(over)} />);
    expect(screen.queryByRole('button', { name: '查看当前稿件' })).toBeNull();
    expect(detailsSpy).not.toHaveBeenCalled();
  });

  it('opens the current manuscript after a real stale-revision observation, without treating it as current output', async () => {
    const stale = projection();
    stale.items[0]!.qualification = {
      status: 'stale',
      reason: 'source-changed',
      expected: ref,
      observed: { ...ref, revision: 'b'.repeat(64) },
      checkedAtMs: 2,
    };
    detailsSpy.mockResolvedValueOnce(stale);
    render(<AgentToolCard result={result()} />);
    click();
    await waitFor(() => expect(useAppStore.getState().writingChapterId).toBe(chapter.id));
  });

  it.each(['missing', 'renamed', 'rejected'] as const)(
    'retains the conversation if the source is %s',
    async (kind) => {
      const data = projection();
      if (kind === 'missing')
        data.items[0]!.qualification = {
          status: 'unavailable',
          reason: 'source-deleted',
          expected: ref,
          checkedAtMs: 1,
        };
      if (kind === 'renamed')
        data.items[0]!.qualification.observed = {
          ...ref,
          locator: { kind: 'chapter-file', key: 'chapters/new.md' },
        };
      if (kind === 'rejected') detailsSpy.mockRejectedValueOnce(new Error('foreign-work'));
      else detailsSpy.mockResolvedValueOnce(data);
      render(<AgentToolCard result={result()} />);
      click();
      await waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
      expect(readFileSpy).not.toHaveBeenCalled();
      expect(useAppStore.getState().activePage).toBe('overview');
      expect(useAppStore.getState().openFiles).toHaveLength(0);
    },
  );

  it.each([null, 'throw'] as const)(
    'does not create an empty editor when the final file read returns %s',
    async (value) => {
      if (value === 'throw') readFileSpy.mockRejectedValueOnce(new Error('read failed'));
      else readFileSpy.mockResolvedValueOnce(null);
      render(<AgentToolCard result={result()} />);
      click();
      await waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
      expect(useAppStore.getState().activePage).toBe('overview');
      expect(useAppStore.getState().openFiles).toHaveLength(0);
    },
  );

  it('invalidates project A→B→A during source qualification', async () => {
    const pending = deferred<SourceDetailsResult>();
    detailsSpy.mockReturnValueOnce(pending.promise);
    render(<AgentToolCard result={result()} />);
    click();
    act(() => {
      useAppStore.setState({
        currentProject: { ...project, path: '/project-b', projectId: '00002' },
      });
      useAppStore.setState({ currentProject: project });
      useAppStore.setState({ novelChapters: [chapter] });
    });
    await act(async () => {
      pending.resolve(projection());
    });
    expect(readFileSpy).not.toHaveBeenCalled();
    expect(useAppStore.getState().activePage).toBe('overview');
  });

  it('invalidates project A→B→A during the actual existing manuscript read', async () => {
    const pending = deferred<string | null>();
    readFileSpy.mockReturnValueOnce(pending.promise);
    render(<AgentToolCard result={result()} />);
    click();
    await waitFor(() => expect(readFileSpy).toHaveBeenCalledTimes(1));
    act(() => {
      useAppStore.setState({
        currentProject: { ...project, path: '/project-b', projectId: '00002' },
      });
      useAppStore.setState({ currentProject: project });
      useAppStore.setState({ novelChapters: [chapter] });
    });
    await act(async () => {
      pending.resolve('Late old body.');
    });
    expect(useAppStore.getState().openFiles).toHaveLength(0);
    expect(useAppStore.getState().activePage).toBe('overview');
  });

  it('does not overwrite text opened and edited while its disk read was pending', async () => {
    const pending = deferred<string | null>();
    readFileSpy.mockReturnValueOnce(pending.promise);
    render(<AgentToolCard result={result()} />);
    click();
    await waitFor(() => expect(readFileSpy).toHaveBeenCalledTimes(1));
    act(() => {
      useAppStore
        .getState()
        .openFile('/project-a/chapters/chapter-1.md', 'chapter-1.md', 'newly opened');
      useAppStore
        .getState()
        .updateFileContent('/project-a/chapters/chapter-1.md', 'Latest author text.');
    });
    await act(async () => {
      pending.resolve('Older disk body.');
    });
    expect(useAppStore.getState().openFiles[0]).toMatchObject({
      content: 'Latest author text.',
      savedContent: 'newly opened',
    });
    expect(useAppStore.getState().hasDirtyFiles()).toBe(true);
  });

  it('has the same navigation entry in the actual Reader-Audit message route', async () => {
    const output = result({
      findings: {
        source: 'reader-audit',
        route: 'escalate_user',
        chapterId: chapter.id,
        items: [{ explanation: 'Author choice', quote: 'Original', location: 'First' }],
      },
    });
    const message = {
      id: 'tool-result',
      role: 'tool',
      content: '',
      createdAt: 1,
      toolResults: [{ toolCallId: 'call-1', ...output }],
    } as AgentMessage;
    useAppStore.setState({ agentMessages: [message] });
    const { container } = render(
      <AgentMessages messages={[message]} loading={false} error={null} />,
    );
    const traceHeader = container.querySelector('.agent-trace-summary-header');
    if (traceHeader) fireEvent.click(traceHeader);
    click();
    await waitFor(() => expect(useAppStore.getState().writingChapterId).toBe(chapter.id));
  });
});
