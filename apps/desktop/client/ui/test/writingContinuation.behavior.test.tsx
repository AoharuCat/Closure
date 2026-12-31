/** C-E real renderer callers and store action; Main IPC is the external boundary. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const preload = vi.hoisted(() => {
  const bridge = {
    acceptChapterCandidate: vi.fn(),
    agent: {
      getAgentSession: vi.fn(),
      readAgentNativeHistory: vi.fn(),
      streamAgentMessage: vi.fn(),
      createAgentSession: vi.fn(),
    },
    fs: { readFile: vi.fn(), writeFile: vi.fn() },
    chapter: { resumeChapterChain: vi.fn(), runChapterChain: vi.fn() },
  };
  Object.defineProperty(window, 'closureDesktop', {
    value: bridge,
    configurable: true,
    writable: true,
  });
  return bridge;
});
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { AgentInput } from '../src/features/agent-panel/AgentInput';
import { WritingPage } from '../src/features/writing/WritingPage';
import { useAppStore } from '../src/shared/store/appStore';
import { useChapterReviewStore } from '../src/shared/store/chapterReviewStore';
import { useSourceUpdatesStore } from '../src/shared/store/sourceUpdatesStore';
import type { ChainRunState } from '../src/shared/store/chainStreamBuffer';
import type { IncompleteChapterOutput } from '@closure/shared-contracts/contracts/chapter-review-presentation';

const project = {
  projectId: '00001',
  path: '/continuation-ui',
  name: 'Writing',
  type: 'novel' as const,
};
const sessionId = 'actual-chain-session';
const chapter = {
  id: 'chapter-1',
  title: 'First chapter',
  sortOrder: 0,
  status: 'draft' as const,
  sections: [{ id: 'section-1', sortOrder: 0, contentFile: 'chapters/chapter-1.md' }],
};
const run: ChainRunState = {
  sessionId,
  runId: 'same-run',
  status: 'paused',
  completedNodes: ['brief-compiler'],
  currentNodeId: 'draft-writer',
  errorNodeId: null,
  streamNodeId: 'draft-writer',
  streamRole: 'writer',
  streamPhase: 'writing',
  streamText: 'Uncommitted stream is not the retained manuscript',
  streaming: false,
  updatedAt: 1,
};
const incompleteOutput: IncompleteChapterOutput = {
  reason: 'output-limit',
  rawContent: '{"title":"Retained writer","text":"Retained live partial\\n\\nEntire retained tail',
  previousCompleteDraft: { text: 'Whole previous complete draft' },
};
function BothEntries() {
  return (
    <>
      <AgentMessages messages={[]} loading={false} error={null} />
      <AgentInput />
      <WritingPage />
    </>
  );
}
beforeEach(() => {
  vi.clearAllMocks();
  useAppStore.getState().clearManuscriptInspection();
  Object.defineProperty(window, 'closureDesktop', {
    value: preload,
    configurable: true,
    writable: true,
  });
  useAppStore.setState({ currentProject: project });
  useAppStore.setState({
    currentProject: project,
    resolvedLocale: 'en-US',
    novelChapters: [chapter],
    openFiles: [],
    activePage: 'overview',
    mainView: 'page',
    agentPanelOpen: true,
    agentExpanded: false,
    agentSessionId: 'visible-conversation',
    agentViewReadonly: false,
    sessionSwitching: false,
    draftSession: false,
    agentChainFallbackHidden: false,
    activeSessionRunning: false,
    agentMessages: [],
    agentError: null,
    pendingAttachments: [],
    attachmentUploadStates: {},
    draftPreset: null,
    writingChapterId: null,
    writingView: 'run',
    selectedChainSessionId: sessionId,
    pendingQuestionsBySession: {},
    pendingPassageResolveBySession: {},
    chainRunBySession: { [sessionId]: run },
    chainTimelineBySession: {},
    chainRunAnchorByProject: { [project.path]: sessionId },
  });
  useChapterReviewStore.setState({
    pausedReviewBySession: {},
    reviewResumingBySession: {},
    reviewResumeErrorBySession: {},
  });
  useSourceUpdatesStore.setState({ sourceUpdatesMode: 'closed' });
  preload.agent.getAgentSession.mockResolvedValue({
    id: sessionId,
    projectPath: project.path,
    sessionRole: 'primary',
    messages: [],
    currentChapterReview: {
      projectPath: project.path,
      sessionId,
      runId: run.runId,
      chapterId: chapter.id,
      revision: 3,
      snapshotHash: 'a'.repeat(64),
      at: 1,
      summary: {
        runId: run.runId,
        pausedStage: 'draft',
        draftContent: 'Prior complete draft',
        incompleteOutput,
      },
    },
  });
});
afterEach(() => {
  cleanup();
  for (const spy of [
    preload.agent.streamAgentMessage,
    preload.chapter.runChapterChain,
    preload.agent.createAgentSession,
    preload.fs.writeFile,
    preload.acceptChapterCandidate,
  ])
    expect(spy).not.toHaveBeenCalled();
});

describe('C-E current paused entry wiring', () => {
  it('both actual entry callers resume the same owner/run once and retain a real refusal', async () => {
    let resolve!: (value: unknown) => void;
    preload.chapter.resumeChapterChain.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const { container } = render(<BothEntries />);
    const input = container.querySelector<HTMLTextAreaElement>('.agent-input-textarea')!;
    fireEvent.change(input, { target: { value: 'Keep my unsent instruction' } });
    const buttons = await screen.findAllByRole('button', { name: 'Continue this run' });
    expect(buttons).toHaveLength(2);
    await waitFor(() =>
      expect(buttons.every((button) => !(button as HTMLButtonElement).disabled)).toBe(true),
    );
    expect(preload.agent.getAgentSession).toHaveBeenCalledTimes(1);
    expect(screen.getAllByText('Writing paused at the output limit')).toHaveLength(2);
    expect(screen.getAllByText('Entire retained tail')).toHaveLength(2);
    fireEvent.click(buttons[0]!);
    fireEvent.click(buttons[1]!);
    expect(preload.chapter.resumeChapterChain).toHaveBeenCalledTimes(1);
    expect(preload.chapter.resumeChapterChain).toHaveBeenCalledWith({
      projectPath: project.path,
      sessionId,
      expectedRunId: run.runId,
      chapterId: chapter.id,
      action: 'continue',
    });
    expect(
      screen
        .getAllByRole('button', { name: 'Continuing…' })
        .every((button) => (button as HTMLButtonElement).disabled),
    ).toBe(true);
    await act(async () => {
      resolve({
        status: 'recovery',
        runId: run.runId,
        completedNodes: [],
        artifacts: [],
        errors: ['native-manual-chapter-fresh-checkpoint-claim-required'],
      });
    });
    expect(useChapterReviewStore.getState().pausedReviewBySession[sessionId]?.draftContent).toBe(
      'Prior complete draft',
    );
    expect(
      useChapterReviewStore.getState().pausedReviewBySession[sessionId]?.incompleteOutput,
    ).toEqual(incompleteOutput);
    expect(useAppStore.getState().chainRunBySession[sessionId]).toBe(run);
    expect(screen.getAllByRole('button', { name: 'Continue this run' })).toHaveLength(2);
    const resumeErrors = screen.getAllByTestId('writing-paused-resume-error');
    expect(resumeErrors).toHaveLength(2);
    for (const errEl of resumeErrors) {
      expect(errEl).toBeVisible();
      expect(errEl).toHaveTextContent('native-manual-chapter-fresh-checkpoint-claim-required');
    }
    expect(
      useChapterReviewStore.getState().reviewResumeErrorBySession[sessionId]?.message,
    ).toContain('native-manual-chapter-fresh-checkpoint-claim-required');
    expect(container.querySelector('.agent-input-textarea')).toBe(input);
    expect(input).toHaveValue('Keep my unsent instruction');
    expect(useAppStore.getState().agentSessionId).toBe('visible-conversation');
  });

  it('the writing entry reads the actual checkpoint into the retained viewer and returns with input intact', async () => {
    useAppStore.setState({ agentSessionId: sessionId });
    const { container } = render(<BothEntries />);
    const input = container.querySelector<HTMLTextAreaElement>('.agent-input-textarea')!;
    fireEvent.change(input, { target: { value: 'Retain this input' } });
    input.focus();
    input.setSelectionRange(2, 6);
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: 'View manuscript' })[1]).toBeEnabled(),
    );
    fireEvent.click(screen.getAllByRole('button', { name: 'View manuscript' })[1]!);
    await waitFor(() =>
      expect(useAppStore.getState().manuscriptInspection?.content).toBe(
        'Retained live partial\n\nEntire retained tail',
      ),
    );
    expect(useAppStore.getState().manuscriptInspection?.incompleteOutput?.reason).toBe(
      'output-limit',
    );
    expect(preload.agent.getAgentSession).toHaveBeenCalledWith(sessionId, project.path);
    expect(preload.agent.readAgentNativeHistory).not.toHaveBeenCalled();
    expect(screen.queryByText('Prior complete draft')).toBeNull();
    expect(screen.queryByText(run.streamText)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Return to conversation' }));
    await waitFor(() => expect(input).toHaveFocus());
    expect(input).toHaveValue('Retain this input');
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 6]);
    expect(useAppStore.getState().agentSessionId).toBe(sessionId);
    expect(preload.chapter.resumeChapterChain).not.toHaveBeenCalled();
  });

  it('a different native checkpoint run stays unavailable without a continue action', async () => {
    preload.agent.getAgentSession.mockResolvedValue({
      id: sessionId,
      currentChapterReview: {
        projectPath: project.path,
        sessionId,
        runId: 'different-run',
        chapterId: chapter.id,
        revision: 3,
        snapshotHash: 'a'.repeat(64),
        at: 1,
        summary: { runId: 'different-run', pausedStage: 'draft', incompleteOutput },
      },
    });
    render(<BothEntries />);
    expect(
      await screen.findAllByText(
        'The current checkpoint is unavailable. Refresh the conversation to check this run.',
      ),
    ).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Continue this run' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'View manuscript' })).toBeNull();
  });

  it('a first incomplete draft hydrates from the actual DTO without an old complete draft or a stream fallback', async () => {
    const first = {
      reason: 'output-limit' as const,
      rawContent: '{"text":"Only retained first draft\\n\\nFinal retained sentence',
    };
    preload.agent.getAgentSession.mockResolvedValue({
      id: sessionId,
      currentChapterReview: {
        projectPath: project.path,
        sessionId,
        runId: run.runId,
        chapterId: chapter.id,
        revision: 3,
        snapshotHash: 'a'.repeat(64),
        at: 1,
        summary: { runId: run.runId, pausedStage: 'draft', incompleteOutput: first },
      },
    });
    const { container } = render(<BothEntries />);
    expect(await screen.findAllByText('Only retained first draft')).toHaveLength(2);
    expect(screen.getAllByText('Final retained sentence')).toHaveLength(2);
    expect(screen.queryByText('Previous complete draft')).toBeNull();
    expect(screen.queryByText(run.streamText)).toBeNull();
    for (const editor of container.querySelectorAll('.writing-paused-text .ProseMirror'))
      expect(editor).toHaveAttribute('contenteditable', 'false');
  });

  it('a subsequent actual summary field reaches the same paused run through the existing action', async () => {
    const next = { ...incompleteOutput, rawContent: '{"text":"Next retained checkpoint body' };
    preload.chapter.resumeChapterChain.mockResolvedValue({
      status: 'paused',
      runId: run.runId,
      pausedStage: 'draft',
      draftContent: 'Prior complete draft',
      incompleteOutput: next,
      completedNodes: [],
      artifacts: [],
      errors: [],
    });
    render(<BothEntries />);
    const button = (await screen.findAllByRole('button', { name: 'Continue this run' }))[0]!;
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() =>
      expect(screen.getAllByText('Next retained checkpoint body')).toHaveLength(2),
    );
    expect(
      useChapterReviewStore.getState().pausedReviewBySession[sessionId]?.incompleteOutput,
    ).toBe(next);
    for (const toggle of screen.getAllByRole('button', { name: 'Previous complete draft' })) {
      fireEvent.click(toggle);
    }
    expect(screen.getAllByText('Whole previous complete draft')).toHaveLength(2);
    expect(
      screen.queryByText('Continuing was not confirmed. The paused draft is retained.'),
    ).toBeNull();
    expect(preload.chapter.resumeChapterChain).toHaveBeenCalledTimes(1);
  });

  it('a failed continuation keeps the whole retained partial visible and does not start another run', async () => {
    preload.chapter.resumeChapterChain.mockResolvedValue({
      status: 'error',
      runId: run.runId,
      modelSelections: [],
      completedNodes: [],
      artifacts: [],
      errors: ['actual-continuation-failed'],
    });
    render(<BothEntries />);
    const button = (await screen.findAllByRole('button', { name: 'Continue this run' }))[0]!;
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    expect(await screen.findAllByText('Writing interrupted; partial draft retained')).toHaveLength(
      2,
    );
    expect(screen.getAllByText('Entire retained tail')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Continue this run' })).toBeNull();
    expect(preload.chapter.resumeChapterChain).toHaveBeenCalledTimes(1);
  });
});
