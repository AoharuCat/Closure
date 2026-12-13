/** Regression: narrow rail chat must yield the actual main surface for an explicit manuscript read. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const preload = vi.hoisted(() => {
  const bridge = {
    acceptChapterCandidate: vi.fn(),
    project: { watchProject: vi.fn(), unwatchProject: vi.fn() },
    agent: {
      getAgentSession: vi.fn(),
      readAgentNativeHistory: vi.fn(),
      streamAgentMessage: vi.fn(),
      abortAgentRun: vi.fn(),
      createAgentSession: vi.fn(),
    },
    fs: { readFile: vi.fn(), writeFile: vi.fn() },
    system: { readSourceLifecycleDetails: vi.fn() },
    chapter: {
      resumeChapterChain: vi.fn(),
      runChapterChain: vi.fn(),
      compileRevisionIntent: vi.fn(),
    },
  };
  Object.defineProperty(window, 'closureDesktop', {
    value: bridge,
    configurable: true,
    writable: true,
  });
  return bridge;
});
// Unrelated automatic saving and the origin page's data queries are outside this navigation composition.
vi.mock('../src/shared/hooks/useAutoSave', () => ({ useAutoSave: () => {} }));
vi.mock('../src/features/overview/OverviewPage', () => ({
  OverviewPage: () => <div>Origin overview</div>,
}));
vi.mock('../src/features/status-bar/StatusBar', () => ({ StatusBar: () => null }));
import { WorkspaceLayout } from '../src/widgets/layout/WorkspaceLayout';
import { useAppStore } from '../src/shared/store/appStore';
import type { AgentMessage } from '../src/shared/store/agentSlice';
import { translate } from '../src/shared/i18n/useI18n';

const project = {
  projectId: '00001',
  path: '/narrow-inspection',
  name: 'Narrow',
  type: 'novel' as const,
};
const chapter = {
  id: 'chapter-1',
  title: 'First chapter',
  sortOrder: 0,
  status: 'draft' as const,
  sections: [{ id: 'section-1', sortOrder: 0, contentFile: 'chapters/chapter-1.md' }],
};
const ref = {
  work: { namespace: 'project', registryId: project.projectId, workId: 'work-a' },
  domain: 'chapter-file',
  sourceId: chapter.id,
  clock: 'chapter-file-sha',
  revision: 'f'.repeat(64),
  locator: { kind: 'chapter-file', key: 'chapters/chapter-1.md' },
};
const baseObserver = window.ResizeObserver;
let resizeWorkspace: (width: number) => void;
function message(saved: boolean): AgentMessage {
  const metadata = {
    type: saved ? 'workbench-chapter-landed' : 'workbench-chapter-draft',
    chainRunId: 'run-A',
    chapterId: chapter.id,
    summary: { runId: 'run-A', status: 'completed' },
    candidate: {
      chapterId: chapter.id,
      runId: 'run-A',
      candidate: { content: 'Selected retained manuscript' },
    },
    ...(saved
      ? {
          applied: true,
          relativePath: 'chapters/chapter-1.md',
          sourceObservations: [ref],
          nativeLeafDisposition: {
            status: 'confirmed',
            evidence: {
              kind: 'native-chapter-source-mutation',
              version: 1,
              operation: {
                projectPath: project.path,
                sessionId: 'session-1',
                originalRequestId: 'original-A',
              },
            },
          },
        }
      : {}),
  };
  return {
    id: 'tool-A',
    nativeEntryId: '12',
    role: 'tool',
    content: '',
    createdAt: 1,
    toolResults: [{ toolName: 'write_chapter', toolCallId: 'call-A', output: 'Result', metadata }],
  };
}

beforeEach(() => {
  // Deliver geometry to the actual layout observer; the setup observer intentionally emits nothing.
  class WorkspaceResizeObserver extends baseObserver {
    constructor(private readonly callback: ResizeObserverCallback) {
      super(callback);
    }
    observe(element: Element) {
      super.observe(element);
      if (element.classList.contains('workspace-body'))
        resizeWorkspace = (width) =>
          this.callback([{ contentRect: { width } } as ResizeObserverEntry], this);
    }
  }
  for (const surface of [window, globalThis])
    Object.defineProperty(surface, 'ResizeObserver', {
      value: WorkspaceResizeObserver,
      configurable: true,
      writable: true,
    });
  useAppStore.getState().clearManuscriptInspection();
  vi.clearAllMocks();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 800 });
  Object.defineProperty(window, 'closureDesktop', {
    value: preload,
    configurable: true,
    writable: true,
  });
  useAppStore.setState({ currentProject: project });
  useAppStore.setState({
    currentProject: project,
    resolvedLocale: 'en-US',
    activePage: 'overview',
    mainView: 'page',
    navigationExpanded: false,
    projectTreeOpen: false,
    agentPanelOpen: false,
    agentPanelWidth: 410,
    agentExpanded: false,
    bottomPanelOpen: false,
    splitDirection: 'none',
    splitFilePath: null,
    agentSessionId: 'session-1',
    agentViewReadonly: false,
    sessionSwitching: false,
    activeSessionRunning: false,
    agentRunStates: {},
    agentMessages: [],
    agentSessions: [],
    draftSession: false,
    pendingToolConfirmBySession: {},
    pendingQuestionsBySession: {},
    pendingPassageResolveBySession: {},
    pendingPatchBySession: {},
    pendingDiffsBySession: {},
    pausedReviewBySession: {},
    chainRunBySession: {},
    chainTimelineBySession: {},
    chainRunAnchorByProject: {},
    dcActivities: [],
    agentError: null,
    novelChapters: [chapter],
    openFiles: [],
    pendingAttachments: [],
    attachmentUploadStates: {},
    draftPreset: null,
    writingChapterId: null,
    sourceUpdatesMode: 'closed',
  });
  preload.agent.getAgentSession.mockResolvedValue({
    id: 'session-1',
    projectPath: project.path,
    sessionRole: 'primary',
    messages: [],
  });
  preload.project.watchProject.mockResolvedValue(undefined);
  preload.agent.readAgentNativeHistory.mockImplementation(async () => ({
    status: 'ok',
    sessionId: 'session-1',
    conversationId: '71',
    entries: [
      {
        entryId: '12',
        raw: {
          id: 12,
          conversationId: 71,
          kind: 'pi.tool-result',
          model: [
            {
              role: 'toolResult',
              toolName: 'write_chapter',
              toolCallId: 'call-A',
              content: [{ type: 'text', text: 'Result' }],
              details: message(false).toolResults![0]!.metadata,
            },
          ],
        },
      },
    ],
  }));
  preload.system.readSourceLifecycleDetails.mockResolvedValue({
    projectPath: project.path,
    work: ref.work,
    checkedAtMs: 1,
    items: [
      {
        expected: ref,
        qualification: { status: 'current', expected: ref, observed: ref, checkedAtMs: 1 },
      },
    ],
  });
  preload.fs.readFile.mockResolvedValue('Current saved manuscript');
});
afterEach(() => {
  cleanup();
  for (const surface of [window, globalThis])
    Object.defineProperty(surface, 'ResizeObserver', {
      value: baseObserver,
      configurable: true,
      writable: true,
    });
  for (const spy of [
    preload.fs.writeFile,
    preload.agent.streamAgentMessage,
    preload.agent.abortAgentRun,
    preload.chapter.resumeChapterChain,
    preload.acceptChapterCandidate,
    preload.chapter.runChapterChain,
    preload.agent.createAgentSession,
    preload.chapter.compileRevisionIntent,
  ])
    expect(spy).not.toHaveBeenCalled();
});

it('C-E Graph mount loads the actual workspace and keeps the existing composer', async () => {
  const { container } = render(<WorkspaceLayout />);
  await screen.findByText('Origin overview');
  fireEvent.click(screen.getByRole('button', { name: 'Open workbench' }));
  await waitFor(() => expect(container.querySelector('.agent-input-textarea')).not.toBeNull());
  const input = container.querySelector<HTMLTextAreaElement>('.agent-input-textarea')!;
  fireEvent.change(input, { target: { value: 'Keep the writing input' } });
  act(() => {
    useAppStore.getState().setActivePage('character_graph');
    useAppStore.getState().setAgentPanelOpen(false);
  });
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  expect(
    await screen.findByText(translate('en-US', 'characterGraph.bridgeUnavailable')),
  ).toBeVisible();
  expect(container.querySelector('#main-content')).toHaveAttribute('aria-hidden', 'false');
  expect(container.querySelector('.agent-input-textarea')).toBe(input);
  expect(input).toHaveValue('Keep the writing input');
});

describe('actual single-surface workspace and original AgentPanel', () => {
  it.each(
    [false, true].flatMap((saved) =>
      ['return', 'navigate', 'supersede', 'project', 'resize', 'navigate-aba', 'session-aba'].map(
        (action) => ({ saved, action }),
      ),
    ),
  )(
    'reveals saved=$saved, action=$action without losing the original composer',
    async ({ saved, action }) => {
      useAppStore.setState({ agentMessages: [message(saved)] });
      if (saved) {
        useAppStore
          .getState()
          .openFile(`${project.path}/chapters/chapter-1.md`, 'chapter-1.md', 'Saved base', {
            activate: false,
          });
        useAppStore
          .getState()
          .updateFileContent(`${project.path}/chapters/chapter-1.md`, 'Dirty current manuscript');
      }
      const files = useAppStore.getState().openFiles;
      const { container } = render(<WorkspaceLayout />);
      await screen.findByText('Origin overview');
      fireEvent.click(screen.getByRole('button', { name: 'Open workbench' }));
      const pane = container.querySelector<HTMLElement>('.workspace-agent-pane')!;
      if (!container.querySelector('.agent-input-textarea')) {
        await act(async () => {
          await vi.dynamicImportSettled();
        });
      }
      const input = container.querySelector<HTMLTextAreaElement>('.agent-input-textarea')!;
      expect(input).not.toBeNull();
      expect(pane).not.toHaveAttribute('inert');
      expect(container.querySelector('#main-content')).toHaveAttribute('aria-hidden', 'true');
      fireEvent.change(input, { target: { value: 'Keep this unsent input' } });
      input.focus();
      input.setSelectionRange(3, 9);
      const group = container.querySelector<HTMLElement>(
        '.agent-tool-run-header, .agent-trace-summary-header',
      );
      if (group) fireEvent.click(group);
      fireEvent.click(
        screen.getByRole('button', { name: saved ? 'Open current manuscript' : 'View manuscript' }),
      );
      await waitFor(() => expect(useAppStore.getState().activePage).toBe('writing'));
      await act(async () => {
        await vi.dynamicImportSettled();
      });
      await screen.findByText(saved ? 'Dirty current manuscript' : 'Selected retained manuscript');
      expect(container.querySelector('#main-content')).toHaveAttribute('aria-hidden', 'false');
      expect(pane).toHaveAttribute('inert');
      expect(container.querySelector('.agent-input-textarea')).toBe(input);
      expect(useAppStore.getState().openFiles).toBe(files);
      expect(preload.fs.readFile).not.toHaveBeenCalledWith(expect.stringContaining('chapters/'));
      if (saved)
        expect(useAppStore.getState().savedManuscriptReturn?.target).not.toHaveProperty('runId');
      else
        expect(useAppStore.getState().manuscriptInspection?.target).toMatchObject({
          runId: 'run-A',
          entryId: '12',
          callId: 'call-A',
        });
      if (action === 'navigate') {
        act(() => useAppStore.getState().setActivePage('overview'));
        expect(pane).toHaveAttribute('inert');
        expect(container.querySelector('#main-content')).toHaveAttribute('aria-hidden', 'false');
        expect(input).toHaveValue('Keep this unsent input');
        return;
      }
      if (action === 'project') {
        act(() => {
          useAppStore.setState({
            currentProject: { ...project, path: '/other-project', projectId: '00002' },
          });
          useAppStore.setState({
            currentProject: project,
            agentSessionId: 'session-1',
            agentViewReadonly: false,
          });
        });
        expect(useAppStore.getState().manuscriptInspection).toBeNull();
        expect(useAppStore.getState().savedManuscriptReturn).toBeNull();
        expect(container.querySelector('.workspace-agent-pane')).toHaveAttribute('inert');
        return;
      }
      if (action === 'resize') {
        act(() => {
          resizeWorkspace(1800);
        });
        expect(pane).not.toHaveAttribute('inert');
        expect(container.querySelector('.agent-input-textarea')).toBe(input);
        act(() => {
          resizeWorkspace(800);
        });
        expect(pane).toHaveAttribute('inert');
        expect(container.querySelector('#main-content')).toHaveAttribute('aria-hidden', 'false');
      }
      const bookmark =
        useAppStore.getState().manuscriptInspection ?? useAppStore.getState().savedManuscriptReturn;
      if (action === 'navigate-aba')
        act(() => {
          useAppStore.getState().setActivePage('overview');
          useAppStore.getState().setActivePage('writing');
        });
      if (action === 'session-aba')
        act(() => {
          useAppStore.setState({ agentSessionId: 'session-2' });
          useAppStore.setState({ agentSessionId: 'session-1' });
        });
      if (action === 'supersede')
        act(() => {
          useAppStore.getState().requestManuscriptInspection();
        });
      const back = screen.getByRole('button', { name: 'Return to conversation' });
      back.focus();
      fireEvent.click(back);
      if (action === 'supersede' || action === 'navigate-aba' || action === 'session-aba') {
        expect(
          useAppStore.getState().manuscriptInspection ??
            useAppStore.getState().savedManuscriptReturn,
        ).toBe(bookmark);
        expect(useAppStore.getState().activePage).toBe('writing');
        expect(pane).toHaveAttribute('inert');
        expect(container.querySelector('#main-content')).toHaveAttribute('aria-hidden', 'false');
        expect(input).toHaveValue('Keep this unsent input');
        return;
      }
      await waitFor(() => expect(input).toHaveFocus());
      expect(pane).not.toHaveAttribute('inert');
      expect(container.querySelector('#main-content')).toHaveAttribute('aria-hidden', 'true');
      expect(container.querySelector('.agent-input-textarea')).toBe(input);
      expect(input).toHaveValue('Keep this unsent input');
      expect([input.selectionStart, input.selectionEnd]).toEqual([3, 9]);
      expect(useAppStore.getState().openFiles).toBe(files);
    },
  );
});
