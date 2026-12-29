// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EnhancedGenerationRuntimeApi, EnhancedRuntimeGoal } from '@closure/shared-contracts';

const { useMockAppStore, createInitialMockAppState } = vi.hoisted(() => {
  // Real Zustand store keeping unrelated 40-slice side effects (projectSubscription
  // auto-resetting agentSessionId + global event listeners) out of this capsule test.
  // FluentProvider, useI18n, useShallow, useEnhancedGenerationRuntime, and
  // useEnhancedGenerationRuntimeStore remain 100% real.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { create } = require('zustand') as typeof import('zustand');

  const createInitialMockAppState = () => ({
    resolvedLocale: 'zh-CN',
    activePage: 'overview',
    writingView: 'manuscript',
    agentExpanded: false,
    agentPanelOpen: false,
    selectedChainSessionId: null as string | null,
    currentProject: {
      projectId: 'p-cap',
      name: 'Novel',
      path: '/proj/enhanced-capsule',
      type: 'novel',
    },
    agentSessionId: 'sess-capsule-1' as string | null,
    draftSession: false,
    sessionSwitching: false,
    agentMessages: [] as unknown[],
    activeSessionRunning: false,
    agentSessions: [] as unknown[],
    chainRunBySession: {} as Record<string, unknown>,
    chainRunAnchorByProject: {} as Record<string, string>,
    bgTasksByChildSession: {} as Record<string, unknown>,
    interruptedWorkItems: [] as unknown[],
    recoveringInterruptedWork: false,
    recoveringItemIds: [] as string[],
    resumingBgTaskIds: [] as string[],
    dcActivities: [] as unknown[],
    diRuns: [] as unknown[],
    diReadingSessions: [] as unknown[],
    diRequestOpenWorkbench: vi.fn(),
    switchAgentSession: vi.fn(),
    resumeAgentBgTask: vi.fn(),
    recoverInterruptedWork: vi.fn(),
    setActivePage: (activePage: string) => {
      useMockAppStore.setState({ activePage });
    },
    setWritingView: (writingView: string) => {
      useMockAppStore.setState({ writingView });
    },
    setAgentExpanded: (agentExpanded: boolean) => {
      useMockAppStore.setState({ agentExpanded });
    },
    setSelectedChainSessionId: (selectedChainSessionId: string | null) => {
      useMockAppStore.setState({ selectedChainSessionId });
    },
    setAgentPanelOpen: (agentPanelOpen: boolean) => {
      useMockAppStore.setState({ agentPanelOpen });
    },
    setWritingPhase: vi.fn(),
  });

  const useMockAppStore = create<ReturnType<typeof createInitialMockAppState>>(() =>
    createInitialMockAppState(),
  );
  return { useMockAppStore, createInitialMockAppState };
});

vi.mock('../src/shared/store/appStore', () => ({
  useAppStore: useMockAppStore,
}));

import { WorkbenchTaskCapsule } from '../src/features/agent-panel/WorkbenchTaskCapsule';
import { deriveEnhancedGoalState } from '../src/shared/components/enhanced/enhancedGoalState';
import { useAppStore } from '../src/shared/store/appStore';
import { useEnhancedGenerationRuntimeStore } from '../src/shared/store/enhancedGenerationRuntimeStore';

const PROJECT_PATH = '/proj/enhanced-capsule';
const SESSION_ID = 'sess-capsule-1';
const operation = {
  projectPath: PROJECT_PATH,
  sessionId: SESSION_ID,
  originalRequestId: 'req-capsule-1',
};

function makeGoal(
  goalKey: string,
  changes: Partial<EnhancedRuntimeGoal> = {},
): EnhancedRuntimeGoal {
  return {
    ref: { operation, goalKey },
    family: 'write',
    running: false,
    completed: false,
    stage: 'resource-paused',
    publication: 'pending',
    revision: 2,
    canContinue: true,
    reasonCode: 'yield',
    ...changes,
  };
}

function wrapper({ children }: { children: ReactNode }) {
  return <FluentProvider theme={webLightTheme}>{children}</FluentProvider>;
}

const api = {
  resolveGoals: vi.fn(),
  listGoals: vi.fn(),
  readGoal: vi.fn(),
  readContentRatings: vi.fn(),
  continueGoal: vi.fn(),
  cancelGoal: vi.fn(),
} satisfies EnhancedGenerationRuntimeApi;

function seedBaseStore(overrides: Record<string, unknown> = {}) {
  useMockAppStore.setState(
    {
      ...createInitialMockAppState(),
      ...overrides,
    },
    true,
  );
}

function renderCapsule(locale = 'zh-CN') {
  return render(
    <WorkbenchTaskCapsule
      locale={locale}
      onInspectChild={vi.fn()}
      onOpenDeepCreative={vi.fn()}
      onShowAll={vi.fn()}
    />,
    { wrapper },
  );
}

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
  useEnhancedGenerationRuntimeStore.getState().reset();

  const defaultGoal = makeGoal('write:ch-01');
  api.resolveGoals.mockResolvedValue({ status: 'available', goals: [defaultGoal] });
  api.listGoals.mockResolvedValue({ status: 'available', goals: [defaultGoal] });
  api.readGoal.mockResolvedValue({ status: 'available', goal: defaultGoal });
  api.readContentRatings.mockImplementation(async ({ ref }) => ({
    status: 'available',
    ref,
    sources: [],
    candidateSummaries: [],
  }));
  api.continueGoal.mockImplementation(async ({ ref, expectedRevision }) => ({
    status: 'available',
    goal: makeGoal(ref.goalKey, {
      ref,
      revision: expectedRevision + 1,
      stage: 'normal',
      running: true,
      canContinue: false,
      reasonCode: undefined,
    }),
  }));
  api.cancelGoal.mockImplementation(async ({ ref, expectedRevision }) => ({
    status: 'available',
    goal: makeGoal(ref.goalKey, {
      ref,
      revision: expectedRevision + 1,
      stage: 'cancelled',
      running: false,
      canContinue: false,
      reasonCode: 'cancelled',
    }),
  }));

  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    value: { chapter: { ...api } },
  });
  seedBaseStore();
});

afterEach(() => {
  cleanup();
  useEnhancedGenerationRuntimeStore.getState().reset();
});

describe('WorkbenchTaskCapsule enhanced runtime integration', () => {
  it('excludes the actual host terminal goal-incomplete resource-paused tuple from waiting capsule, never mutates host stage, and recovers dynamically when canContinue turns true', async () => {
    const user = userEvent.setup();
    const terminalIncomplete = makeGoal('revise:ch-01', {
      family: 'revise',
      completed: false,
      running: false,
      stage: 'resource-paused',
      publication: 'confirmed',
      revision: 4,
      canContinue: false,
      reasonCode: 'goal-incomplete',
      budget: {
        caps: { tokens: 60_000 },
        known: {},
        held: {},
        hasUnknown: true,
        hasViolation: false,
      },
    });

    expect(deriveEnhancedGoalState(terminalIncomplete, null)).toMatchObject({
      isCompleted: false,
      isCancelled: false,
      isRunning: false,
      isTerminalGoalIncompleteAfterEffects: true,
      isPaused: false,
      isTerminalFailed: true,
    });

    api.resolveGoals.mockResolvedValueOnce({ status: 'available', goals: [terminalIncomplete] });
    const { container } = renderCapsule();

    await waitFor(() => expect(api.resolveGoals).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      const entries = Object.values(useEnhancedGenerationRuntimeStore.getState().entries);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.goal.stage).toBe('resource-paused');
    });

    // Excluded from waiting group ("0 项需要你", no "去回答" / "已暂停 · 等待继续"); surfaced calmly without alert blinking.
    const capsuleBtn = container.querySelector('.wb-task-capsule');
    expect(capsuleBtn?.getAttribute('aria-label')).toContain('0 项需要你');
    expect(capsuleBtn?.getAttribute('aria-label')).toContain('1 项历史异常记录');
    expect(capsuleBtn?.classList.contains('has-interrupted')).toBe(false);
    expect(container.querySelector('.wb-task-capsule-wait')).toBeNull();
    expect(screen.queryByText(/需要你|已暂停 · 等待继续|去回答/)).toBeNull();

    // Dynamic false -> true on canContinue immediately restores waiting controls without latching.
    const reopened = makeGoal('revise:ch-01', {
      ...terminalIncomplete,
      revision: 5,
      canContinue: true,
    });
    api.resolveGoals.mockResolvedValueOnce({ status: 'available', goals: [reopened] });
    api.listGoals.mockResolvedValueOnce({
      status: 'available',
      goals: [
        {
          ...reopened,
          revision: 6,
          stage: 'normal',
          running: true,
          canContinue: false,
          reasonCode: undefined,
        },
      ],
    });
    await act(async () => {
      await useEnhancedGenerationRuntimeStore.getState().refresh({
        kind: 'session',
        projectPath: PROJECT_PATH,
        sessionId: SESSION_ID,
      });
    });

    const trigger = await screen.findByRole('button', { name: /后台任务.*1 项需要你/ });
    await user.click(trigger);
    expect(screen.getByText('修订')).toBeTruthy();
    expect(screen.getByText('已暂停 · 等待继续')).toBeTruthy();
    const continueBtn = screen.getByRole('button', { name: '继续', exact: true });
    expect(continueBtn).toBeEnabled();
    await user.click(continueBtn);
    await waitFor(() =>
      expect(api.continueGoal).toHaveBeenCalledWith(
        expect.objectContaining({
          ref: reopened.ref,
          expectedRevision: 5,
        }),
      ),
    );
    expect(api.continueGoal.mock.calls[0]?.[0]).not.toHaveProperty('additionalBudget');
  });

  it('preserves ordinary resource-paused goals (reconciling, budget-paused, and yield) in waiting group', async () => {
    const user = userEvent.setup();
    const reconcilingGoal = makeGoal('chat:reconciling', {
      family: 'chat',
      stage: 'resource-paused',
      publication: 'unknown',
      reasonCode: 'publication-uncertain',
      canContinue: false,
    });
    const budgetGoal = makeGoal('world:budget', {
      family: 'world-extraction',
      stage: 'resource-paused',
      publication: 'pending',
      reasonCode: 'budget-paused',
      canContinue: true,
      budget: {
        caps: { tokens: 1_000 },
        known: { tokens: 1_000 },
        held: {},
        hasUnknown: false,
        hasViolation: true,
      },
    });
    const yieldGoal = makeGoal('summary:yield', {
      family: 'setting-summary',
      stage: 'resource-paused',
      publication: 'pending',
      reasonCode: 'yield',
      canContinue: true,
    });

    api.resolveGoals.mockResolvedValueOnce({
      status: 'available',
      goals: [reconcilingGoal, budgetGoal, yieldGoal],
    });
    renderCapsule();

    const trigger = await screen.findByRole('button', { name: /后台任务.*3 项需要你/ });
    await user.click(trigger);

    expect(screen.getByText('对话')).toBeTruthy();
    expect(screen.getByText('世界提取')).toBeTruthy();
    expect(screen.getByText('设定摘要')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: '去回答', exact: true })).toHaveLength(3);
    // Only the yield goal gets direct capsule Continue; reconciling (canContinue=false) and budget-paused do not.
    expect(screen.getAllByRole('button', { name: '继续', exact: true })).toHaveLength(1);
  });

  it('preserves completed originalWorkflowPending (completed-E) continuation with binary completed fact and without stop/cancel', async () => {
    const user = userEvent.setup();
    const completedPlain = makeGoal('write:done', {
      family: 'write',
      completed: true,
      stage: 'normal',
      publication: 'confirmed',
      canContinue: false,
      running: false,
      reasonCode: undefined,
    });
    const completedPendingClosed = makeGoal('write:pending-closed', {
      family: 'write',
      completed: true,
      stage: 'normal',
      publication: 'confirmed',
      originalWorkflowPending: true,
      canContinue: false,
      running: false,
      reasonCode: undefined,
    });

    api.resolveGoals.mockResolvedValueOnce({
      status: 'available',
      goals: [completedPlain, completedPendingClosed],
    });
    const { container } = renderCapsule();
    await waitFor(() => expect(api.resolveGoals).toHaveBeenCalledTimes(1));
    expect(container.querySelector('.wb-task-capsule')).toBeNull();

    const completedPendingReady = makeGoal('revise:pending-ready', {
      family: 'revise',
      completed: true,
      stage: 'normal',
      publication: 'confirmed',
      originalWorkflowPending: true,
      canContinue: true,
      running: false,
      revision: 6,
      reasonCode: undefined,
    });
    api.resolveGoals.mockResolvedValueOnce({
      status: 'available',
      goals: [completedPendingReady],
    });
    api.continueGoal.mockResolvedValueOnce({
      status: 'available',
      goal: {
        ...completedPendingReady,
        revision: 7,
        canContinue: false,
        originalWorkflowPending: false,
      },
    });
    api.listGoals.mockResolvedValueOnce({
      status: 'available',
      goals: [
        {
          ...completedPendingReady,
          revision: 7,
          canContinue: false,
          originalWorkflowPending: false,
        },
      ],
    });

    await act(async () => {
      await useEnhancedGenerationRuntimeStore.getState().refresh({
        kind: 'session',
        projectPath: PROJECT_PATH,
        sessionId: SESSION_ID,
      });
    });

    const trigger = await screen.findByRole('button', { name: /后台任务.*1 项需要你/ });
    await user.click(trigger);

    expect(document.querySelector('.wb-task-dot--ok')).not.toBeNull();
    expect(document.querySelector('.wb-task-dot--warn')).toBeNull();
    expect(screen.getByText('已完成目标')).toBeTruthy();
    expect(screen.getByText('已发布 · 原流程待继续')).toBeTruthy();
    expect(screen.queryByText(/已暂停|未完成/)).toBeNull();
    expect(screen.queryByRole('button', { name: /停止|取消/ })).toBeNull();

    const continueWorkflowBtn = screen.getByRole('button', { name: '继续原流程', exact: true });
    expect(continueWorkflowBtn).toBeEnabled();
    await user.click(continueWorkflowBtn);

    await waitFor(() =>
      expect(api.continueGoal).toHaveBeenCalledWith(
        expect.objectContaining({
          ref: completedPendingReady.ref,
          expectedRevision: 6,
        }),
      ),
    );
    expect(api.continueGoal.mock.calls[0]?.[0]).not.toHaveProperty('additionalBudget');
    expect(api.cancelGoal).not.toHaveBeenCalled();
  });

  it('guards enhancedCapsuleScope against draftSession and sessionSwitching', async () => {
    seedBaseStore({ draftSession: true, sessionSwitching: false });
    const { container } = renderCapsule();

    await act(async () => {
      await Promise.resolve();
    });
    expect(api.resolveGoals).not.toHaveBeenCalled();
    expect(container.querySelector('.wb-task-capsule')).toBeNull();

    act(() => {
      useAppStore.setState({ draftSession: false, sessionSwitching: true });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(api.resolveGoals).not.toHaveBeenCalled();
    expect(container.querySelector('.wb-task-capsule')).toBeNull();

    act(() => {
      useAppStore.setState({ draftSession: false, sessionSwitching: false });
    });
    await waitFor(() =>
      expect(api.resolveGoals).toHaveBeenCalledExactlyOnceWith({
        projectPath: PROJECT_PATH,
        sessionId: SESSION_ID,
      }),
    );
  });

  it('routes both write and revise goals to WritingPage run view while opening AgentPanel for non-chapter families', async () => {
    const user = userEvent.setup();
    const writeGoal = makeGoal('write:ch-01', {
      family: 'write',
      stage: 'resource-paused',
      publication: 'unknown',
      canContinue: false,
    });
    const reviseGoal = makeGoal('revise:ch-01', {
      family: 'revise',
      stage: 'resource-paused',
      publication: 'unknown',
      canContinue: false,
    });
    const chatGoal = makeGoal('chat:turn-01', {
      family: 'chat',
      stage: 'resource-paused',
      publication: 'unknown',
      canContinue: false,
    });

    api.resolveGoals.mockResolvedValueOnce({
      status: 'available',
      goals: [reviseGoal, writeGoal, chatGoal],
    });
    seedBaseStore({
      activePage: 'overview',
      writingView: 'manuscript',
      agentExpanded: true,
      agentPanelOpen: false,
      selectedChainSessionId: null,
      chainRunBySession: {
        [SESSION_ID]: {
          runId: 'chain-run-1',
          status: 'completed',
          completedNodes: [],
          streamText: '',
          updatedAt: 1,
        } as never,
      },
    });

    renderCapsule();
    const trigger = await screen.findByRole('button', { name: /后台任务.*3 项需要你/ });

    // 1) Revise goal -> WritingPage ('run' view), collapses fullscreen workbench, selects chain session
    await user.click(trigger);
    await user.click(screen.getAllByRole('button', { name: '去回答', exact: true })[0]!);
    expect(useAppStore.getState().activePage).toBe('writing');
    expect(useAppStore.getState().writingView).toBe('run');
    expect(useAppStore.getState().agentExpanded).toBe(false);
    expect(useAppStore.getState().selectedChainSessionId).toBe(SESSION_ID);

    // 2) Write goal -> WritingPage ('run' view), collapses fullscreen workbench, selects chain session
    act(() => {
      useAppStore.setState({
        activePage: 'overview',
        writingView: 'manuscript',
        agentExpanded: true,
        selectedChainSessionId: null,
      });
    });
    await user.click(screen.getByRole('button', { name: /后台任务.*3 项需要你/ }));
    await user.click(screen.getAllByRole('button', { name: '去回答', exact: true })[1]!);
    expect(useAppStore.getState().activePage).toBe('writing');
    expect(useAppStore.getState().writingView).toBe('run');
    expect(useAppStore.getState().agentExpanded).toBe(false);
    expect(useAppStore.getState().selectedChainSessionId).toBe(SESSION_ID);

    // 3) Non-chapter goal (chat) -> opens AgentPanel without switching activePage to 'writing'
    act(() => {
      useAppStore.setState({ activePage: 'overview', agentPanelOpen: false });
    });
    await user.click(screen.getByRole('button', { name: /后台任务.*3 项需要你/ }));
    await user.click(screen.getAllByRole('button', { name: '去回答', exact: true })[2]!);
    expect(useAppStore.getState().activePage).toBe('overview');
    expect(useAppStore.getState().agentPanelOpen).toBe(true);
  });

  it('avoids duplicate chain kind/name and strips raw model IDs from subagent capsule rows', async () => {
    const user = userEvent.setup();
    api.resolveGoals.mockResolvedValue({ status: 'available', goals: [] });
    useAppStore.setState({
      agentSessionId: SESSION_ID,
      chainRunBySession: {
        [SESSION_ID]: {
          sessionId: SESSION_ID,
          runId: 'chain-run-nodeless',
          status: 'paused',
          completedNodes: [],
          currentNodeId: null,
          streamNodeId: null,
          errorNodeId: null,
          streamText: '',
          streaming: false,
          updatedAt: Date.now(),
        } as never,
      },
      bgTasksByChildSession: {
        'child-council-1': {
          childSessionId: 'child-council-1',
          taskId: 'bg-council-1',
          parentSessionId: SESSION_ID,
          projectPath: PROJECT_PATH,
          role: 'council-member-agent·gemini-4-neon-high·冲突张力',
          status: 'running',
          notify: 'silent',
          startedAt: Date.now() - 5_000,
          updatedAt: Date.now(),
        },
      },
    });
    renderCapsule();
    const trigger = await screen.findByRole('button', { name: /后台任务/ });
    await user.click(trigger);

    const chainRowName = document.body.textContent ?? '';
    expect(chainRowName).not.toContain('写作链写作链');
    expect(chainRowName).not.toContain('写作链 写作链');
    expect(screen.getByText('冲突张力')).toBeTruthy();
    expect(chainRowName).not.toContain('gemini-4-neon-high');
  });
});
