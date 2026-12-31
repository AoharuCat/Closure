import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { ChainTimelineFeed } from '../src/features/writing/ChainTimeline';
import { readManuscriptInspection } from '../src/features/writing/manuscriptInspection';
import { WritingManuscriptInspection } from '../src/features/writing/WritingManuscriptInspection';
import { WritingPausedRun } from '../src/features/writing/WritingPausedRun';
import { resolvePausedNoticeKey } from '../src/features/writing/writingPausedRunHelpers';
import { useAppStore } from '../src/shared/store/appStore';
import { useChapterReviewStore } from '../src/shared/store/chapterReviewStore';
import { formatCheckpointResumeError } from '../src/shared/store/chapterReviewTypes';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { translate } from '../src/shared/i18n/useI18n';
import type { ManuscriptInspectionSelection } from '../src/shared/store/writingPageSlice';

const getAgentSession = vi.fn();
const readAgentNativeHistory = vi.fn();
const resumeChapterChain = vi.fn();

const winProject = {
  projectId: '00001',
  path: 'c:/Users/Demo/Books/Novel',
  name: 'Novel',
  type: 'novel' as const,
};
const winResolvedPath = 'C:\\Users\\Demo\\Books\\Novel';
const chapter = {
  id: 'ch-10',
  title: '第10章',
  sortOrder: 9,
  status: 'draft' as const,
  sections: [{ id: 'sec-10', sortOrder: 0, contentFile: 'chapters/ch-10.md' }],
};
const pausedTarget = {
  kind: 'paused' as const,
  projectId: winProject.projectId,
  projectPath: winProject.path,
  sessionId: 'sess-primary',
  runId: 'run-10',
  chapterId: chapter.id,
};
const pausedReviewPayload = (
  projectPath = winResolvedPath,
  draftContent = '---\norder: 9\n---\n\n# 第10章\n\n雨夜灯火。',
) => ({
  projectPath,
  sessionId: 'sess-primary',
  runId: 'run-10',
  chapterId: chapter.id,
  revision: 2,
  snapshotHash: 'a'.repeat(64),
  at: 1000,
  summary: {
    runId: 'run-10',
    pausedStage: 'final' as const,
    draftContent,
    reviewSummary: { verdict: 'pass', reasons: [], loopCount: 0, capExhausted: false },
  },
});

describe('Run 28 P1 regressions: inspection identity, frontmatter preview, pause notice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(window, 'closureDesktop', {
      value: {
        agent: { getAgentSession, readAgentNativeHistory },
        chapter: { resumeChapterChain },
      },
      configurable: true,
      writable: true,
    });
    useAppStore.setState({
      currentProject: winProject,
      resolvedLocale: 'zh-CN',
      novelChapters: [chapter],
      agentSessionId: 'sess-primary',
      agentRunStates: {},
      pendingQuestionsBySession: {},
      chainRunBySession: {},
    } as never);
    useChapterReviewStore.setState({
      pausedReviewBySession: {},
      reviewResumingBySession: {},
      reviewResumeErrorBySession: {},
      reviewSelectionBySession: {},
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('R28-1: accepts primary sessions with undefined/null sessionRole, null parentId, and Windows path casing/slash equivalence', async () => {
    for (const extra of [
      { sessionRole: undefined, parentId: undefined },
      { sessionRole: null, parentId: null },
      { sessionRole: 'primary', parentId: null },
    ]) {
      getAgentSession.mockResolvedValueOnce({
        id: 'sess-primary',
        projectPath: winResolvedPath,
        messages: [],
        currentChapterReview: pausedReviewPayload(winResolvedPath),
        ...extra,
      });
      const read = await readManuscriptInspection(pausedTarget, () => true);
      expect(read).toMatchObject({
        status: 'available',
        target: { chapterId: 'ch-10', revision: 2 },
      });
    }
  });

  it('R28-1: still rejects child/fork/stub sessions, non-null parentId, and mismatched Windows project paths', async () => {
    const cases: Array<Record<string, unknown>> = [
      { sessionRole: 'child' },
      { sessionRole: 'fork' },
      { sessionRole: 'unexpected' },
      { agentName: 'chapter-reextract' },
      { agentName: 'chapter-chain-dogfood' },
      { parentId: 'parent-1' },
      { parentId: '' },
      { projectPath: 'D:\\Other\\Books\\Novel' },
      { projectPath: '' },
    ];
    for (const extra of cases) {
      getAgentSession.mockResolvedValueOnce({
        id: 'sess-primary',
        projectPath: winResolvedPath,
        messages: [],
        currentChapterReview: pausedReviewPayload(winResolvedPath),
        ...extra,
      });
      expect(await readManuscriptInspection(pausedTarget, () => true)).toEqual({
        status: 'unavailable',
        reason: 'identity',
      });
    }
  });

  it('R28-1: rejects mismatched Windows path inside currentChapterReview even when session matches', async () => {
    getAgentSession.mockResolvedValueOnce({
      id: 'sess-primary',
      projectPath: winResolvedPath,
      messages: [],
      currentChapterReview: pausedReviewPayload('D:\\Other\\Books\\Novel'),
    });
    expect(await readManuscriptInspection(pausedTarget, () => true)).toEqual({
      status: 'unavailable',
      reason: 'identity',
    });
  });

  it('R28-2: strips leading YAML frontmatter in WritingPausedRun previews without mutating stored draftContent', async () => {
    const rawDraft = '---\norder: 9\n---\n\n# 第10章\n\n雨夜灯火。';
    const run = {
      sessionId: 'sess-primary',
      runId: 'run-10',
      status: 'paused' as const,
      completedNodes: ['draft-writer-agent'],
      currentNodeId: 'route-agent',
      errorNodeId: null,
      streamNodeId: null,
      streamRole: null,
      streamPhase: null,
      streamText: '',
      streaming: false,
      startedAt: 1000,
      updatedAt: 2000,
    };
    getAgentSession.mockResolvedValueOnce({
      id: 'sess-primary',
      projectPath: winResolvedPath,
      status: 'paused',
      messages: [],
      pendingQuestions: [],
      currentChapterReviewUnavailable: null,
      currentChapterReview: pausedReviewPayload(winResolvedPath, rawDraft),
    });
    useAppStore.setState({ chainRunBySession: { 'sess-primary': run } } as never);
    const { container } = render(
      <ClosureFluentProvider>
        <WritingPausedRun sessionId="sess-primary" run={run} />
      </ClosureFluentProvider>,
    );
    await waitFor(() => {
      expect(container.querySelector('.writing-paused-text')).not.toBeNull();
    });
    const text = container.querySelector('.writing-paused-text')!.textContent ?? '';
    expect(text).toContain('雨夜灯火。');
    expect(text).not.toContain('order: 9');
    expect(container.querySelector('.writing-paused-text hr')).toBeNull();
    expect(
      useChapterReviewStore.getState().pausedReviewBySession['sess-primary']?.draftContent,
    ).toBe(rawDraft);
  });

  it('R28-2: strips leading YAML frontmatter in WritingManuscriptInspection main and previousComplete previews', async () => {
    const rawDraft = '---\norder: 9\n---\n\n# 第10章\n\n检查稿正文。';
    const rawPrev = '---\norder: 8\n---\n\n# 旧稿\n\n上一版正文。';
    const selection: ManuscriptInspectionSelection = {
      target: { ...pausedTarget, revision: 2, snapshotHash: 'a'.repeat(64), at: 1000 },
      content: rawDraft,
      incompleteOutput: {
        reason: 'output-limit',
        rawContent: rawDraft,
        previousCompleteDraft: { text: rawPrev },
      },
      origin: {
        projectEpoch: 0,
        sessionId: 'sess-primary',
        activePage: 'writing',
        mainView: 'page',
        agentPanelOpen: true,
        agentExpanded: false,
        isCurrent: () => true,
        dispose: () => {},
        restoreFocus: () => {},
      },
    };
    const { container } = render(
      <ClosureFluentProvider>
        <WritingManuscriptInspection selection={selection} />
      </ClosureFluentProvider>,
    );
    const bodyText = container.querySelector('.writing-inspection-text')!.textContent ?? '';
    expect(bodyText).toContain('检查稿正文。');
    expect(bodyText).not.toContain('order: 9');
    expect(container.querySelector('.writing-inspection-text hr')).toBeNull();
    expect(selection.content).toBe(rawDraft);
    expect(selection.incompleteOutput?.previousCompleteDraft?.text).toBe(rawPrev);
    const prevTrigger = screen.getByText(
      translate('zh-CN', 'workbench.continuation.previousComplete'),
    );
    expect(prevTrigger).toBeVisible();
    fireEvent.click(prevTrigger);
    await waitFor(() => {
      const prevEl = container.querySelector('.writing-paused-text');
      expect(prevEl?.textContent).toContain('上一版正文。');
      expect(prevEl?.textContent).not.toContain('order: 8');
      expect(prevEl?.querySelector('hr')).toBeNull();
    });
  });

  it('R28-3: resolves stage-appropriate pause notices and reserves legacyApprovalStopped for empty resumeOptions', () => {
    const base = {
      paused: true,
      checkpointStatus: 'available' as const,
      isResearchSuspension: false,
      hasIncomplete: false,
      isBriefStage: false,
      identified: true,
    };
    expect(
      resolvePausedNoticeKey({ ...base, stage: 'final', resumeOptions: ['accept', 'redo'] }),
    ).toBe('workbench.continuation.finalReviewPaused');
    expect(
      resolvePausedNoticeKey({ ...base, stage: 'draft', resumeOptions: ['continue', 'redo'] }),
    ).toBe('workbench.continuation.reviewPaused');
    expect(
      resolvePausedNoticeKey({ ...base, stage: 'revision-guard', resumeOptions: ['continue'] }),
    ).toBe('workbench.continuation.reviewPaused');
    expect(resolvePausedNoticeKey({ ...base, stage: 'final', resumeOptions: ['abort'] })).toBe(
      'workbench.continuation.reviewPaused',
    );
    expect(
      resolvePausedNoticeKey({ ...base, stage: 'final', resumeOptions: ['continue', 'redo'] }),
    ).toBe('workbench.continuation.reviewPaused');
    expect(resolvePausedNoticeKey({ ...base, stage: 'final', resumeOptions: [] })).toBe(
      'workbench.legacyApprovalStopped',
    );
    expect(
      resolvePausedNoticeKey({
        ...base,
        isBriefStage: true,
        stage: 'brief',
        resumeOptions: ['continue'],
      }),
    ).toBe('workbench.continuation.briefPaused');
    for (const locale of ['zh-CN', 'en-US']) {
      for (const key of [
        'workbench.continuation.finalReviewPaused',
        'workbench.continuation.reviewPaused',
        'workbench.legacyApprovalStopped',
      ]) {
        expect(translate(locale, key)).not.toBe(key);
      }
    }
  });
});

describe('Run 29 regressions: accept error persistence, inspection provenance, timeline cold restore, AgentMessages dedup', () => {
  const pausedRun = {
    sessionId: 'sess-primary',
    runId: 'run-10',
    status: 'paused' as const,
    completedNodes: ['brief-compiler-node', 'brief-reviewer-node'],
    currentNodeId: 'route-agent',
    errorNodeId: null,
    streamNodeId: null,
    streamRole: null,
    streamPhase: null,
    streamText: '',
    streaming: false,
    startedAt: 1000,
    updatedAt: 2000,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(window, 'closureDesktop', {
      value: {
        agent: { getAgentSession, readAgentNativeHistory },
        chapter: { resumeChapterChain },
      },
      configurable: true,
      writable: true,
    });
    useAppStore.setState({
      currentProject: winProject,
      resolvedLocale: 'zh-CN',
      novelChapters: [chapter],
      agentSessionId: 'sess-primary',
      agentViewReadonly: false,
      activeSessionRunning: false,
      sessionSwitching: false,
      draftSession: false,
      agentRunStates: {},
      pendingQuestionsBySession: {},
      escalateFindingsBySession: {},
      chainRunBySession: { 'sess-primary': pausedRun },
      chainRunAnchorByProject: {},
      activePage: 'overview',
      mainView: 'page',
      writingView: 'manuscript',
      selectedChainSessionId: null,
      manuscriptInspection: null,
    } as never);
    useChapterReviewStore.setState({
      pausedReviewBySession: {},
      reviewResumingBySession: {},
      reviewResumeErrorBySession: {},
      reviewSelectionBySession: {},
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('R29-P0-2: shows saving label while accepting final draft and persists friendly inline error on failure', async () => {
    let resolveResume!: (value: unknown) => void;
    resumeChapterChain.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveResume = resolve;
      }),
    );
    getAgentSession.mockResolvedValue({
      id: 'sess-primary',
      projectPath: winResolvedPath,
      status: 'paused',
      messages: [],
      pendingQuestions: [],
      currentChapterReviewUnavailable: null,
      currentChapterReview: pausedReviewPayload(winResolvedPath),
    });

    const { container } = render(
      <ClosureFluentProvider>
        <WritingPausedRun sessionId="sess-primary" run={pausedRun} />
      </ClosureFluentProvider>,
    );
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '接受终稿' })).toBeEnabled();
    });
    fireEvent.click(screen.getByRole('button', { name: '接受终稿' }));

    await waitFor(() => {
      const busyBtn = screen.getByRole('button', { name: '正在保存终稿…' });
      expect(busyBtn).toHaveAttribute('aria-busy', 'true');
      expect(busyBtn).toBeDisabled();
    });

    await act(async () => {
      resolveResume({
        runId: 'run-10',
        status: 'error',
        errors: ['chapter chain resume refused: workbench-checkpoint-pre-failed'],
      });
    });

    const expectedMsg = translate('zh-CN', 'agent.errorWorkbenchCheckpointPreFailed');
    await waitFor(() => {
      expect(useChapterReviewStore.getState().reviewResumeErrorBySession['sess-primary']).toEqual({
        code: 'error',
        message: expectedMsg,
        runId: 'run-10',
      });
      const errEl = container.querySelector('[data-testid="writing-paused-resume-error"]');
      expect(errEl?.textContent).toContain(expectedMsg);
      expect(errEl?.textContent).not.toContain('workbench-checkpoint-pre-failed');
    });
    expect(screen.getByRole('button', { name: '接受终稿' })).not.toHaveAttribute('aria-busy');

    // Cross-run isolation: an error from another run must not bleed into run-10.
    act(() => {
      useChapterReviewStore.setState({
        reviewResumeErrorBySession: {
          'sess-primary': { code: 'error', message: '旧运行错误', runId: 'other-run' },
        },
      });
    });
    expect(container.querySelector('[data-testid="writing-paused-resume-error"]')).toBeNull();

    // Verify friendly mapping of additional backend refusal codes.
    expect(
      formatCheckpointResumeError('zh-CN', 'workbench-checkpoint-operation-closed').message,
    ).toBe(translate('zh-CN', 'agent.errorWorkbenchCheckpointPreFailed'));
    expect(formatCheckpointResumeError('zh-CN', 'native-chapter-checkpoint-consumed').message).toBe(
      translate('zh-CN', 'agent.errorChainResumeRefused'),
    );
    expect(
      formatCheckpointResumeError('zh-CN', 'native-chapter-final-accept-landing-receipt-required')
        .message,
    ).toBe(translate('zh-CN', 'agent.errorFinalAcceptFailed'));
  });

  it('R29-3: hides raw runId UUID from inspection header banner and keeps it in collapsible provenance dl', () => {
    const selection: ManuscriptInspectionSelection = {
      target: {
        ...pausedTarget,
        runId: 'c2fce99d-1234-5678-9abc-def012345678',
        revision: 2,
        snapshotHash: 'a'.repeat(64),
        at: 1000,
      },
      content: '# 第10章\n\n核对正文。',
      origin: {
        projectEpoch: 0,
        sessionId: 'sess-primary',
        activePage: 'writing',
        mainView: 'page',
        agentPanelOpen: true,
        agentExpanded: false,
        isCurrent: () => true,
        dispose: () => {},
        restoreFocus: () => {},
      },
    };
    const { container } = render(
      <ClosureFluentProvider>
        <WritingManuscriptInspection selection={selection} />
      </ClosureFluentProvider>,
    );
    const headerNote = container.querySelector('.writing-inspection-provenance')?.textContent ?? '';
    expect(headerNote).toBe(translate('zh-CN', 'workbench.manuscript.paused'));
    expect(headerNote).not.toContain('c2fce99d-1234-5678-9abc-def012345678');

    fireEvent.click(screen.getByText(translate('zh-CN', 'workbench.manuscript.provenance')));
    const dlText = container.querySelector('.writing-inspection-identities dl')?.textContent ?? '';
    expect(dlText).toContain(translate('zh-CN', 'workbench.manuscript.run'));
    expect(dlText).toContain('c2fce99d-1234-5678-9abc-def012345678');
  });

  it('R29-6: lights up completedNodes as done (and current paused node as paused) on cold restore without entries', () => {
    const { container } = render(
      <ChainTimelineFeed
        timeline={undefined}
        run={{
          ...pausedRun,
          completedNodes: ['brief-compiler-node', 'brief-reviewer-node', 'route-agent'],
          currentNodeId: 'route-agent',
          status: 'paused',
        }}
      />,
    );
    expect(
      container
        .querySelector('[data-node-id="brief-compiler-node"]')
        ?.getAttribute('data-node-status'),
    ).toBe('done');
    expect(
      container
        .querySelector('[data-node-id="brief-compiler-node"]')
        ?.classList.contains('writing-node--done'),
    ).toBe(true);
    expect(
      container
        .querySelector('[data-node-id="brief-reviewer-node"]')
        ?.getAttribute('data-node-status'),
    ).toBe('done');
    const pausedNode = container.querySelector('[data-node-id="route-agent"]');
    expect(pausedNode?.getAttribute('data-node-status')).toBe('paused');
    expect(pausedNode?.classList.contains('writing-node--paused')).toBe(true);
    expect(
      container
        .querySelector('[data-node-id="draft-writer-agent"]')
        ?.getAttribute('data-node-status'),
    ).toBe('pending');
  });

  it('R29-6: lights up paused currentNodeId even when not yet included in completedNodes', () => {
    const { container } = render(
      <ChainTimelineFeed
        timeline={undefined}
        run={{
          ...pausedRun,
          completedNodes: ['brief-compiler-node'],
          currentNodeId: 'draft-writer-agent',
          status: 'paused',
        }}
      />,
    );
    expect(
      container
        .querySelector('[data-node-id="brief-compiler-node"]')
        ?.getAttribute('data-node-status'),
    ).toBe('done');
    const pausedNode = container.querySelector('[data-node-id="draft-writer-agent"]');
    expect(pausedNode?.getAttribute('data-node-status')).toBe('paused');
    expect(pausedNode?.classList.contains('writing-node--paused')).toBe(true);
  });

  it('R29-4: collapses duplicate paused card in AgentMessages only when viewing the same Writing Run without pending questions or research suspension', () => {
    getAgentSession.mockResolvedValue({
      id: 'sess-primary',
      projectPath: winResolvedPath,
      status: 'paused',
      messages: [],
      pendingQuestions: [],
      currentChapterReviewUnavailable: null,
      currentChapterReview: pausedReviewPayload(winResolvedPath),
    });
    act(() => {
      useAppStore.setState({
        activePage: 'writing',
        writingView: 'run',
        selectedChainSessionId: 'sess-primary',
        pendingQuestionsBySession: {},
      } as never);
    });
    const { container } = render(
      <ClosureFluentProvider>
        <AgentMessages messages={[]} loading={false} error={null} />
      </ClosureFluentProvider>,
    );
    expect(
      container.querySelector('[data-testid="agent-paused-in-writing-run-notice"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-writing-paused-run="run-10"]')).toBeNull();

    // Pending question suppresses the notice consistently with WritingPausedRun.
    act(() => {
      useAppStore.setState({
        pendingQuestionsBySession: { 'sess-primary': [{ id: 'q-1', question: '确认?' }] },
      } as never);
    });
    expect(
      container.querySelector('[data-testid="agent-paused-in-writing-run-notice"]'),
    ).toBeNull();
    expect(container.querySelector('[data-writing-paused-run="run-10"]')).toBeNull();

    // Research suspension keeps the dialogue-facing card visible instead of cross-pointing.
    act(() => {
      useAppStore.setState({ pendingQuestionsBySession: {} } as never);
      useChapterReviewStore.setState({
        pausedReviewBySession: {
          'sess-primary': {
            type: 'chapter_review',
            stage: 'draft',
            chainRunId: 'run-10',
            resumeOptions: ['redo', 'abort'],
            researchSuspension: {
              question: '核查冲突',
              gaps: [],
            },
          } as never,
        },
      });
    });
    expect(
      container.querySelector('[data-testid="agent-paused-in-writing-run-notice"]'),
    ).toBeNull();

    // Switching away from Writing Run restores the full paused card.
    act(() => {
      useChapterReviewStore.setState({ pausedReviewBySession: {} });
      useAppStore.setState({ activePage: 'outline' } as never);
    });
    expect(
      container.querySelector('[data-testid="agent-paused-in-writing-run-notice"]'),
    ).toBeNull();
    expect(container.querySelector('[data-writing-paused-run="run-10"]')).not.toBeNull();
  });
});
