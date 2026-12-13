/**
 * 09-13 子3 CR-7（09-18 CR 批 B）：对话栏后台链待审卡。
 *
 * design §1.3「暂停的是后台链：不抢——chip badge「待审」+ 对话栏提示卡」的后半承诺补全：
 * 本项目内**非视图会话**的 paused 链（chainRunBySession × 项目归属过滤 × sid !== agentSessionId）
 * 在对话栏渲染 ReviewPendingNotice 轻量卡（跳写作页 + 选链 + 进审阅——W5 接口已在）。
 *
 * 覆盖：
 * - 后台 paused 链（stub 车道 sid ≠ 视图会话）→ 卡渲染 + 跳转三联动（setActivePage('writing')
 *   + setSelectedChainSessionId + setWritingPhase('review')）。
 * - 去重：视图会话自身的 paused 链（chainRun 键 = agentSessionId）不重复渲染（既有
 *   hasPausedReview 位承载）。
 * - 项目归属过滤：他项目 paused 链不渲染（sameProjectPath 单源）；running/终态链不渲染。
 *
 * mirror agentPanelManualCompact.test：mock IPC 边界，slice/组件真实跑；en locale 真实 i18n。
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  (window as any).closureDesktop = {};
});

import { AgentPanel } from '../src/features/agent-panel/AgentPanel';
import { useAppStore } from '../src/shared/store/appStore';
import { __clearAgentEventTracks, rememberSessionProject } from '../src/shared/store/agentEvents';

const RUN_BASE = {
  completedNodes: ['brief-compiler-node'],
  currentNodeId: 'route-agent',
  errorNodeId: null,
  streamNodeId: null,
  streamRole: null,
  streamPhase: null,
  streamText: '',
  streaming: false,
  updatedAt: 1_700_000_000_000,
};

function seedStore(overrides: Record<string, unknown> = {}) {
  // 两段式 seed（先 currentProject 触发项目切换重置，尘埃落定再补会话态——gear 测试同款）。
  useAppStore.setState({
    currentProject: { projectId: 'p1', name: 'Cold City', path: 'I:/echo/project', type: 'novel' },
  } as any);
  useAppStore.getState().resetAgentForProjectSwitch();
  useAppStore.setState({
    resolvedLocale: 'en-US',
    activePage: 'overview',
    writingPhase: 'run',
    agentSessionId: 'session-1',
    activeSessionRunning: false,
    agentRunStates: {},
    agentError: null,
    agentMessages: [],
    agentSkills: [],
    agentSkillError: null,
    loadAgentSkills: vi.fn().mockResolvedValue(undefined),
    skillPackages: [],
    skillPackagesLoading: false,
    loadSkillPackages: vi.fn().mockResolvedValue(undefined),
    toggleSkillPackage: vi.fn(),
    toggleSkill: vi.fn(),
    agentParticipationGear: 'smart',
    chainRunBySession: {},
    chainTimelineBySession: {},
    chainRunAnchorByProject: {},
    selectedChainSessionId: null,
    pausedReviewBySession: {},
    pendingPatchBySession: {},
    escalateFindingsBySession: {},
    ...overrides,
  } as any);
}

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  __clearAgentEventTracks();
  const bridge = window.closureDesktop as any;
  for (const key of Object.keys(bridge)) delete bridge[key];
  ((bridge as any).agent = {
    ...((bridge as any).agent ?? {}),
    ...{
      abortAgentRun: vi.fn(),
      streamAgentMessage: vi.fn(),
      listAgentBgTasks: vi.fn(async () => ({ tasks: [] })),
      listAgentSessions: vi.fn(async () => ({ sessions: [] })),
    },
  }),
    ((bridge as any).chapter = {
      ...((bridge as any).chapter ?? {}),
      ...{ resumeChapterChain: vi.fn() },
    }),
    ((bridge as any).research = {
      ...((bridge as any).research ?? {}),
      ...{ activityList: vi.fn(async () => ({ activities: [] })) },
    }),
    ((bridge as any).workbench = {
      ...((bridge as any).workbench ?? {}),
      ...{
        readNativeWorkbench: vi.fn(async () => undefined),
        readNativeWorkbenchTarget: vi.fn(async () => undefined),
        listNativeWorkbenchMessages: vi.fn(async () => ({ messages: [] })),
        browseNativeWorkbenchDrafts: vi.fn(async () => ({ drafts: [] })),
      },
    }),
    bridge;
});

afterEach(() => {
  cleanup();
  __clearAgentEventTracks();
});

const chapterReviewNotices = () =>
  document.querySelectorAll('[data-review-pending-kind="chapter-review"]');

describe('AgentPanel 后台链待审卡（CR-7）', () => {
  it('never revives a background paused chain as a review jump or automatic execution', () => {
    rememberSessionProject('chain-stub', 'I:/echo/project');
    const chains = { 'chain-stub': { ...RUN_BASE, sessionId: 'chain-stub', status: 'paused' } };
    const raw = {
      'chain-stub': {
        type: 'chapter_review',
        stage: 'final',
        draftContent: 'Unapplied background draft',
      },
    };
    seedStore({
      chainRunBySession: chains,
      pausedReviewBySession: raw,
      writingView: 'manuscript',
      writingChapterId: 'ch1',
    });
    render(<AgentPanel />);
    expect(chapterReviewNotices()).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Open Writing page' })).toBeNull();
    const state = useAppStore.getState();
    expect(state.activePage).toBe('overview');
    expect(state.selectedChainSessionId).toBeNull();
    expect(state.writingPhase).toBe('run');
    expect(state.writingView).toBe('manuscript');
    expect(state.writingChapterId).toBe('ch1');
    expect(state.chainRunBySession).toBe(chains);
    expect(state.pausedReviewBySession).toBe(raw);
    expect((window as any).closureDesktop.chapter.resumeChapterChain).not.toHaveBeenCalled();
    expect((window as any).closureDesktop.agent.streamAgentMessage).not.toHaveBeenCalled();
  });

  it('keeps original current-session checkpoint and native history without executable review cards', () => {
    rememberSessionProject('session-1', 'I:/echo/project');
    const raw = {
      'session-1': {
        type: 'chapter_review',
        stage: 'final',
        draftContent: 'Original final draft',
        resumeOptions: ['accept', 'redo', 'abort'],
      },
    };
    const messages = [
      {
        id: 'saved-tool',
        nativeEntryId: 'actual-saved-entry',
        role: 'tool',
        content: '',
        createdAt: 1,
        toolResults: [
          { toolName: 'write_chapter', output: 'Old paused result', metadata: raw['session-1'] },
        ],
      },
    ];
    seedStore({
      chainRunBySession: { 'session-1': { ...RUN_BASE, sessionId: 'session-1', status: 'paused' } },
      pausedReviewBySession: raw,
      agentMessages: messages,
    });
    render(<AgentPanel />);
    expect(chapterReviewNotices()).toHaveLength(0);
    expect(document.querySelector('.chapter-review-panel')).toBeNull();
    expect(useAppStore.getState().pausedReviewBySession).toBe(raw);
    expect(useAppStore.getState().agentMessages).toBe(messages);
  });

  it('keeps actual ask_author questions available despite legacy review payloads', () => {
    const question = {
      questionId: 'author-question',
      question: 'Which ending should remain?',
      createdAt: 1,
    };
    seedStore({
      pendingQuestionsBySession: { 'session-1': [question] },
      pausedReviewBySession: { 'session-1': { type: 'chapter_review', draftContent: 'Old draft' } },
    });
    render(<AgentPanel />);
    expect(screen.getByText(question.question)).toBeInTheDocument();
    expect(document.querySelector('.agent-question-card-textarea')).not.toBeNull();
    expect(chapterReviewNotices()).toHaveLength(0);
    expect(useAppStore.getState().pendingQuestionsBySession['session-1']?.[0]).toBe(question);
  });

  it('项目过滤 + 状态过滤：他项目 paused 链 / 本项目 running 链 → 不渲染', () => {
    rememberSessionProject('chain-other', 'I:/other/project');
    rememberSessionProject('chain-running', 'I:/echo/project');
    seedStore({
      chainRunBySession: {
        'chain-other': { ...RUN_BASE, sessionId: 'chain-other', status: 'paused' },
        'chain-running': { ...RUN_BASE, sessionId: 'chain-running', status: 'running' },
        'chain-done': { ...RUN_BASE, sessionId: 'chain-done', status: 'completed' },
      },
    });
    render(<AgentPanel />);

    expect(chapterReviewNotices()).toHaveLength(0);
  });

  it('无后台 paused 链 → 零卡（通知区不占位）', () => {
    seedStore();
    render(<AgentPanel />);
    expect(chapterReviewNotices()).toHaveLength(0);
  });
});
