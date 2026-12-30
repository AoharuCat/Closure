import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readManuscriptInspection } from '../src/features/writing/manuscriptInspection';
import { WritingManuscriptInspection } from '../src/features/writing/WritingManuscriptInspection';
import { WritingPausedRun } from '../src/features/writing/WritingPausedRun';
import { resolvePausedNoticeKey } from '../src/features/writing/writingPausedRunHelpers';
import { useAppStore } from '../src/shared/store/appStore';
import { useChapterReviewStore } from '../src/shared/store/chapterReviewStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { translate } from '../src/shared/i18n/useI18n';
import type { ManuscriptInspectionSelection } from '../src/shared/store/writingPageSlice';

const getAgentSession = vi.fn();
const readAgentNativeHistory = vi.fn();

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
      value: { agent: { getAgentSession, readAgentNativeHistory } },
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
