import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentInput } from '../src/features/agent-panel/AgentInput';
import {
  countAwaitingAuthorSessions,
  selectComposerAuthorGate,
} from '../src/features/agent-panel/authorGateState';
import { CandidateQuestionCard } from '../src/features/agent-panel/CandidateQuestionCard';
import { sanitizeEscalateTextForAuthor } from '../src/features/agent-panel/questionDisplayFormat';
import { formatDraftDisplayTitle } from '../src/features/agent-panel/workbenchDraftTitle';
import { buildCommandRegistry } from '../src/features/command-palette/commandRegistry';
import { StatusBar } from '../src/features/status-bar/StatusBar';
import { BatchWritingLaunchDialog } from '../src/features/writing/BatchWritingLaunchDialog';
import { EscalateAdjudicationCard } from '../src/features/writing/EscalateAdjudicationCard';
import { WritingPausedRun } from '../src/features/writing/WritingPausedRun';
import { useAppStore } from '../src/shared/store/appStore';
import { useChapterReviewStore } from '../src/shared/store/chapterReviewStore';
import type { ChainRunState } from '../src/shared/store/chainStreamBuffer';
import type { EscalateFindingsEntry } from '../src/shared/store/chainTimeline';

function wrapper({ children }: { children: ReactNode }) {
  return <FluentProvider theme={webLightTheme}>{children}</FluentProvider>;
}

const PLAN_ESCALATE: EscalateFindingsEntry = {
  source: 'plan-review',
  runId: 'run-esc-25',
  route: 'escalate_user',
  chapterId: 'ch_8',
  items: [
    {
      dimension: 'info-gap-control',
      severity: 'hard',
      grounding: 'brief.deviations[0].reason',
      note: '角色提前获知密码（sc-8-2）与前文矛盾 sc-8-3',
    },
  ],
  at: 100,
};

function makePausedRun(runId = 'run-esc-25'): ChainRunState {
  return {
    sessionId: 'sess-25',
    runId,
    status: 'paused',
    completedNodes: ['brief-compiler-node'],
    currentNodeId: 'brief-reviewer-node',
    errorNodeId: null,
    streamNodeId: null,
    streamRole: null,
    streamPhase: null,
    streamText: '',
    streaming: false,
    updatedAt: 200,
  };
}

beforeEach(() => {
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    currentProject: { projectId: 'p-25', name: 'TestBook', path: '/proj-25', type: 'novel' },
    agentSessionId: 'sess-25',
    selectedChainSessionId: null,
    agentSessions: [
      { id: 'sess-25', title: 'S', createdAt: 1, updatedAt: 1, trackScope: 'public' },
    ],
    agentSessionTrackScope: 'public',
    agentViewReadonly: false,
    agentMode: 'execution',
    activeSessionRunning: false,
    sessionSwitching: false,
    agentRunStates: {},
    agentMessages: [],
    agentError: null,
    pendingQuestionsBySession: {},
    pendingToolConfirmBySession: {},
    pendingPassageResolveBySession: {},
    escalateFindingsBySession: {},
    chainRunBySession: {},
    novelChapters: [
      {
        id: 'ch-1',
        title: '第一章',
        sortOrder: 0,
        status: 'final',
        displayNumber: '1',
        sections: [{ id: 's1', sortOrder: 0, contentFile: 'chapters/ch1.md', wordCount: 2500 }],
      },
      {
        id: 'ch-2',
        title: '第二章',
        sortOrder: 1,
        status: 'draft',
        displayNumber: '2',
        sections: [{ id: 's2', sortOrder: 0, contentFile: 'chapters/ch2.md', wordCount: 0 }],
      },
    ],
    projectWritingRulesByPath: {},
    batchWritingDialogOpen: false,
  } as never);
  useChapterReviewStore.setState({
    pausedReviewBySession: {},
    reviewResumingBySession: {},
    reviewAcceptFinal: vi.fn().mockResolvedValue(undefined),
    reviewContinue: vi.fn().mockResolvedValue(undefined),
    reviewRedo: vi.fn().mockResolvedValue(undefined),
    reviewAbort: vi.fn().mockResolvedValue(undefined),
  } as never);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Batch writing and author gate UI regressions', () => {
  it('BUG-P0-33B: WritingPausedRun renders reset action on unavailable checkpoint, scrolls into view, and suppresses escalate card while Leader is running', async () => {
    const scrollSpy = vi.fn();
    const prevScroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollSpy;
    try {
      (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
        agent: {
          getSession: vi.fn(async () => ({
            id: 'sess-25',
            status: 'paused',
            currentChapterReview: null,
            currentChapterReviewUnavailable: null,
          })),
        },
      };
      const run = makePausedRun('run-unavail-25');
      useAppStore.setState({ chainRunBySession: { 'sess-25': run } } as never);
      render(<WritingPausedRun sessionId="sess-25" run={run} />, { wrapper });

      await waitFor(() => {
        expect(screen.getByTestId('writing-paused-reset-checkpoint-btn')).toBeTruthy();
      });
      await waitFor(() => {
        expect(scrollSpy).toHaveBeenCalled();
      });
    } finally {
      HTMLElement.prototype.scrollIntoView = prevScroll;
    }

    cleanup();
    useAppStore.setState({
      escalateFindingsBySession: { 'sess-25': PLAN_ESCALATE },
      chainRunBySession: { 'sess-25': makePausedRun('run-esc-25') },
      agentRunStates: { 'sess-25': { sessionId: 'sess-25', phase: 'running', updatedAt: 1 } },
    } as never);
    const suppressed = render(
      <WritingPausedRun sessionId="sess-25" run={makePausedRun('run-esc-25')} />,
      { wrapper },
    );
    expect(suppressed.container.querySelector('[data-escalate-review]')).toBeNull();
  });

  it('BUG-P1-39: StatusBar and AgentInput reflect active escalateFindingsBySession without double-counting', () => {
    useAppStore.setState({
      escalateFindingsBySession: { 'sess-25': PLAN_ESCALATE },
      pendingQuestionsBySession: {
        'sess-25': [{ questionId: 'q1', question: 'Q?', candidates: [] }],
      },
      chainRunBySession: { 'sess-25': makePausedRun('run-esc-25') },
    } as never);
    const bar = render(<StatusBar />, { wrapper });
    expect(bar.container.querySelector('[data-agent-status="awaiting"]')).not.toBeNull();
    bar.unmount();

    // Escalate alone still surfaces awaiting in StatusBar and locks AgentInput
    useAppStore.setState({ pendingQuestionsBySession: {} } as never);
    const bar2 = render(<StatusBar />, { wrapper });
    expect(bar2.container.querySelector('[data-agent-status="awaiting"]')?.textContent).toContain(
      '等待你',
    );
    bar2.unmount();

    const inp = render(<AgentInput />, { wrapper });
    expect(inp.container.querySelector('[data-author-gate="escalate"]')).not.toBeNull();
    expect(inp.container.querySelector('.agent-input-textarea')).toBeNull();
    expect(inp.getByTestId('agent-input-go-to-review-btn')).toBeTruthy();
    // P1-2: escalate banner omits the dead Stop button
    expect(inp.queryByRole('button', { name: '停止' })).toBeNull();

    // P1-2: non-paused chain states never brick the composer or show awaiting
    for (const status of ['error', 'interrupted', 'running', undefined] as const) {
      const state = {
        agentSessionId: 'sess-25',
        escalateFindingsBySession: { 'sess-25': PLAN_ESCALATE },
        chainRunBySession: status ? { 'sess-25': { ...makePausedRun('run-esc-25'), status } } : {},
      };
      expect(countAwaitingAuthorSessions(state)).toBe(0);
      expect(selectComposerAuthorGate(state, 'exec:').hasActiveEscalate).toBe(false);
    }
  });

  it('BUG-P1-41: CandidateQuestionCard shows upToCurrentChapter for target-chapter and unbound for whole-book-author-plan', () => {
    useAppStore.setState({
      pendingQuestionsBySession: {
        'sess-25': [
          {
            questionId: 'read-context:1',
            question: '请选择阅读范围',
            candidates: [{ headline: '全书作者计划' }, { headline: '仅前文已写章节' }],
            readContextQuestion: { version: 1 },
            readContextChoices: [
              { selection: { hBoundary: 'whole-book-author-plan', pov: 'author' } },
              { selection: { hBoundary: 'target-chapter', pov: 'author' } },
            ],
          },
        ],
      },
    } as never);
    const { container } = render(<CandidateQuestionCard />, { wrapper });
    const text = container.textContent ?? '';
    expect(text).toContain('时间范围：不限故事时间点');
    expect(text).toContain('时间范围：仅限本章之前');
  });

  it('BUG-P2-28: formatDraftDisplayTitle deduplicates legacy prefix, strips numeric entry IDs, and localizes round tokens', () => {
    const zh = (n: string) => `第 ${n} 轮`;
    expect(
      formatDraftDisplayTitle(
        '历史 历史同步记录 · entry 10426 · r12',
        '历史同步记录',
        '未命名',
        zh,
      ),
    ).toBe('历史同步记录 · 第 12 轮');
    expect(
      formatDraftDisplayTitle('写章检查点 · r4', '历史同步记录', '未命名', (n) => `Round ${n}`),
    ).toBe('写章检查点 · Round 4');
    expect(
      formatDraftDisplayTitle(
        'legacy-story-sync:abc · entry 99 · r9',
        '历史同步记录',
        '未命名',
        zh,
      ),
    ).toBe('历史同步记录 · 第 9 轮');
    // P2-1: uppercase R18 must never be corrupted into Round 18
    expect(formatDraftDisplayTitle('外传 - R18', '历史同步记录', '未命名', zh)).toBe('外传 - R18');
    expect(formatDraftDisplayTitle('R18 番外', '历史同步记录', '未命名', zh)).toBe('R18 番外');
  });

  it('BUG-P2-29: EscalateAdjudicationCard strips raw scene IDs and hides raw internal JSON grounding paths', () => {
    useAppStore.setState({
      escalateFindingsBySession: { 'sess-25': PLAN_ESCALATE },
      chainRunBySession: { 'sess-25': makePausedRun('run-esc-25') },
    } as never);
    const { container } = render(<EscalateAdjudicationCard sessionId="sess-25" />, { wrapper });
    const text = container.textContent ?? '';
    expect(text).toContain('角色提前获知密码');
    expect(text).not.toContain('sc-8-2');
    expect(text).not.toContain('sc-8-3');
    expect(text).not.toContain('brief.deviations[0].reason');
    // P2-2: paired parentheses & plotPoints/characterProgressions sanitization
    expect(sanitizeEscalateTextForAuthor('（brief.goal 与前文矛盾）')).toBe('（与前文矛盾）');
    expect(sanitizeEscalateTextForAuthor('冲突（plotPoints[1].reason）')).toBe('冲突');
    expect(
      sanitizeEscalateTextForAuthor('（characterProgressions.hero[0].state 与前文矛盾）'),
    ).toBe('（与前文矛盾）');
    // Wave #31 P1-4: bare field names, entity IDs, tool invocations & override marker
    const sanitized = sanitizeEscalateTextForAuthor(
      '【作者已放行冲突】plotPoints[0] 与 manipulationDirectives[0] 与 [1] 引用 assetRefs、timeHorizon、mustHide、readerKnows、hintOnly、rule-ash-index、item-brass-key、faction-iron、prom-letter（调用 recall_story(mode="entries")，另见 read_chapters）',
    );
    expect(sanitized).toContain('第1个情节点');
    expect(sanitized).toContain('第1、2条人物手法提示');
    expect(sanitized).toContain('关联设定');
    expect(sanitized).toContain('时间范围');
    expect(sanitized).toContain('本章暂不揭露项');
    expect(sanitized).toContain('读者已知信息');
    expect(sanitized).toContain('相关规则设定');
    expect(sanitized).toContain('相关道具');
    expect(sanitized).toContain('相关阵营');
    expect(sanitized).toContain('相关伏笔');
    expect(sanitized).not.toMatch(
      /【作者已放行冲突】|plotPoints\[0\]|manipulationDirectives|assetRefs|timeHorizon|mustHide|readerKnows|hintOnly|rule-ash-index|item-brass-key|faction-iron|prom-letter|recall_story|read_chapters/,
    );
  });

  it('Item 9: BatchWritingLaunchDialog respects adult-track badge, 00000 sandbox guard, syncs participation gear, and avoids internal tool IDs', async () => {
    const sendAgentMessage = vi.fn().mockResolvedValue(true);
    const setAgentPanelOpen = vi.fn();
    const setGearSpy = vi.fn().mockResolvedValue({ ok: true });
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      agent: {
        setAgentSessionParticipationGear: setGearSpy,
      },
    };
    useAppStore.setState({
      batchWritingDialogOpen: true,
      agentSessions: [
        { id: 'sess-25', title: 'Adult', createdAt: 1, updatedAt: 1, trackScope: 'adult' },
      ],
      agentSessionTrackScope: 'adult',
      projectWritingRulesByPath: { '/proj-25': { bookDistributionProfile: 'dual_track_hybrid' } },
      sendAgentMessage,
      setAgentPanelOpen,
    } as never);
    render(<BatchWritingLaunchDialog />, { wrapper });
    expect(screen.getByTestId('batch-writing-track-badge').getAttribute('data-track-scope')).toBe(
      'adult',
    );
    expect(screen.getByTestId('batch-writing-adult-warning')).toBeTruthy();
    expect((screen.getByTestId('batch-writing-start-input') as HTMLInputElement).value).toBe('2');

    // Switch to balanced gear and toggle one category
    fireEvent.click(screen.getByTestId('batch-writing-gear-balanced'));
    expect(screen.getByTestId('batch-writing-balanced-categories')).toBeTruthy();
    fireEvent.click(screen.getByTestId('batch-writing-ask-direction_turn'));

    fireEvent.click(screen.getByTestId('batch-writing-launch-submit'));
    await waitFor(() => expect(sendAgentMessage).toHaveBeenCalledTimes(1));
    expect(setGearSpy).toHaveBeenCalledWith('sess-25', '/proj-25', 'balanced', {
      balancedAskCategories: ['protagonist_safety', 'information_gap'],
    });
    expect(setAgentPanelOpen).toHaveBeenCalledWith(true);
    const prompt = String(sendAgentMessage.mock.calls[0]?.[0] ?? '');
    expect(prompt).not.toContain('advance_batch');
    expect(prompt).not.toContain('start_batch');
    expect(prompt).not.toContain('write_chapter');
    expect(prompt).toContain('成人轨');
    await waitFor(() => expect(useAppStore.getState().batchWritingDialogOpen).toBe(false));
  });

  it('Item 9: BatchWritingLaunchDialog disables submission in 00000 sandbox showcase', () => {
    useAppStore.setState({
      currentProject: {
        projectId: '00000',
        name: 'Demo',
        path: '/demo-00000',
        type: 'novel',
        isSandboxShowcase: true,
      },
    } as never);
    // Project switch resets dialog state via registerProjectReset; reopen afterwards to verify disabled guard
    expect(useAppStore.getState().batchWritingDialogOpen).toBe(false);
    useAppStore.getState().setBatchWritingDialogOpen(true);
    render(<BatchWritingLaunchDialog />, { wrapper });
    expect(screen.getByTestId('batch-writing-launch-submit')).toBeDisabled();
  });

  it('P0-4 & P0-5: BatchWritingLaunchDialog fail-closes on track mismatches and blocks readonly agent/session modes', () => {
    // public_serialized + adult session scope fail-closes to public track & blocks submit
    useAppStore.setState({
      batchWritingDialogOpen: true,
      agentMode: 'execution',
      agentSessions: [
        { id: 'sess-25', title: 'Pub', createdAt: 1, updatedAt: 1, trackScope: 'adult' },
      ],
      agentSessionTrackScope: 'adult',
      projectWritingRulesByPath: { '/proj-25': { bookDistributionProfile: 'public_serialized' } },
    } as never);
    const r1 = render(<BatchWritingLaunchDialog />, { wrapper });
    expect(screen.getByTestId('batch-writing-track-badge').getAttribute('data-track-scope')).toBe(
      'public',
    );
    expect(screen.getByTestId('batch-writing-track-mismatch')).toBeTruthy();
    expect(screen.getByTestId('batch-writing-launch-submit')).toBeDisabled();
    r1.unmount();

    // adult_native_r18 + public session scope blocks mismatch
    useAppStore.setState({
      agentSessions: [
        { id: 'sess-25', title: 'Ad', createdAt: 1, updatedAt: 1, trackScope: 'public' },
      ],
      agentSessionTrackScope: 'public',
      projectWritingRulesByPath: { '/proj-25': { bookDistributionProfile: 'adult_native_r18' } },
    } as never);
    const r2 = render(<BatchWritingLaunchDialog />, { wrapper });
    expect(screen.getByTestId('batch-writing-track-mismatch')).toBeTruthy();
    expect(screen.getByTestId('batch-writing-launch-submit')).toBeDisabled();
    r2.unmount();

    // P0-5: agentMode === 'readonly' blocks both command palette entry and dialog submit
    useAppStore.setState({
      agentMode: 'readonly',
      agentSessions: [
        { id: 'sess-25', title: 'RO', createdAt: 1, updatedAt: 1, trackScope: 'public' },
      ],
      projectWritingRulesByPath: { '/proj-25': { bookDistributionProfile: 'public_serialized' } },
    } as never);
    const cmds = buildCommandRegistry({
      hasProject: true,
      t: (k) => k,
      openSettings: () => {},
      openAbout: () => {},
      checkForUpdate: () => {},
      toggleProjectTree: () => {},
      toggleBottomPanel: () => {},
      newProject: () => {},
      openProject: () => {},
      saveFile: () => {},
      closeFile: () => {},
      reopenClosed: () => {},
    });
    expect(cmds.find((c) => c.id === 'startBatchWriting')).toBeUndefined();
    render(<BatchWritingLaunchDialog />, { wrapper });
    expect(screen.getByTestId('batch-writing-launch-submit')).toBeDisabled();
  });

  it('BatchWritingLaunchDialog inherits post-write mode override/global and locks standard when project post_write_depth is full', async () => {
    const sendAgentMessage = vi.fn().mockResolvedValue(true);
    useAppStore.setState({
      agentMode: 'execution',
      defaultPostWriteMode: 'compact_budgeted',
      creativeFields: {},
      sendAgentMessage,
      batchWritingDialogOpen: true,
    } as never);
    const r1 = render(<BatchWritingLaunchDialog />, { wrapper });
    expect(screen.getByTestId('batch-writing-mode-compact').getAttribute('aria-checked')).toBe(
      'true',
    );
    // Editing note survives external defaultPostWriteMode updates while open.
    fireEvent.change(screen.getByTestId('batch-writing-note-input'), {
      target: { value: '保留我的备注' },
    });
    useAppStore.setState({ defaultPostWriteMode: 'full_5axis' } as never);
    expect((screen.getByTestId('batch-writing-note-input') as HTMLTextAreaElement).value).toBe(
      '保留我的备注',
    );
    // Submitting compact syncs postWriteModeOverride back to chapterReviewStore before IPC send.
    fireEvent.click(screen.getByTestId('batch-writing-launch-submit'));
    await waitFor(() => expect(sendAgentMessage).toHaveBeenCalledTimes(1));
    expect(useChapterReviewStore.getState().postWriteModeOverride).toBe('compact_budgeted');
    r1.unmount();

    useAppStore.setState({
      creativeFields: { creative_preferences: { post_write_depth: 'full' } },
      batchWritingDialogOpen: true,
    } as never);
    render(<BatchWritingLaunchDialog />, { wrapper });
    expect(screen.getByTestId('batch-writing-mode-standard').getAttribute('aria-checked')).toBe(
      'true',
    );
    expect(screen.getByTestId('batch-writing-mode-compact')).toBeDisabled();
    expect(screen.getByText('本项目已锁定完整五轴同步')).toBeTruthy();
  });
});
