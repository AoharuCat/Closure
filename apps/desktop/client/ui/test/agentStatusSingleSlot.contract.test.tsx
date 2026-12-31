import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  EnhancedGenerationGoalProjection,
  EnhancedGenerationRuntimeSnapshot,
} from '@closure/shared-contracts';
import {
  dismissEnhancedGoalId,
  EnhancedGoalStatusStrip,
  getEnhancedGoalIdentity,
  selectInlineEnhancedGoals,
  selectRecentFailedEnhancedGoals,
  selectStatusBarEnhancedSummary,
  type EnhancedGoalStripEntry,
} from '../src/shared/components/enhanced';
import { AgentAttentionRail } from '../src/features/agent-panel/AgentAttentionRail';
import { InterruptedWorkBanner } from '../src/features/agent-panel/InterruptedWorkBanner';
import { StatusBar } from '../src/features/status-bar/StatusBar';
import { useAppStore } from '../src/shared/store/appStore';
import { useEnhancedGenerationRuntimeStore } from '../src/shared/store/enhancedGenerationRuntimeStore';
import { translate } from '../src/shared/i18n/useI18n';

const PROJECT_PATH = 'C:/fixture/single-slot-contract';
const SESSION_ID = 'sess-single-slot';

function wrapper({ children }: { children: ReactNode }) {
  return <FluentProvider theme={webLightTheme}>{children}</FluentProvider>;
}

const zhT = (key: string, params?: Record<string, string | number>) =>
  translate('zh-CN', key, params);

function makeGoal(
  id: string,
  overrides: Partial<EnhancedGenerationGoalProjection> = {},
): EnhancedGenerationGoalProjection {
  return {
    ref: {
      goalKey: `goal:${id}`,
      operation: {
        originalRequestId: `req-${id}`,
        projectPath: PROJECT_PATH,
        sessionId: SESSION_ID,
      },
    },
    family: 'setting-summary',
    stage: 'resource-paused',
    running: false,
    completed: false,
    canContinue: false,
    publication: 'pending',
    reasonCode: 'host-fault',
    revision: 1,
    ...overrides,
  } as EnhancedGenerationGoalProjection;
}

function makeEntry(goal: EnhancedGenerationGoalProjection): EnhancedGoalStripEntry {
  return {
    goal,
    busy: null,
    error: null,
    onContinue: vi.fn(async () => ({ ok: true as const })),
    onCancel: vi.fn(async () => ({ ok: true as const })),
  };
}

describe('Single-slot status architecture contract (Phase 1)', () => {
  beforeEach(() => {
    localStorage.clear();
    useAppStore.setState({
      currentProject: {
        path: PROJECT_PATH,
        projectId: 'p-single-slot',
        name: 'Single Slot',
        type: 'novel',
      },
      resolvedLocale: 'zh-CN',
      agentSessionId: SESSION_ID,
      agentPanelOpen: true,
      activePage: 'overview',
      runtimeIncidentsBySession: {},
    } as never);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('excludes terminal-failed setting-summary goals from inline strips and StatusBar', () => {
    const failedEntries = [
      makeEntry(makeGoal('f1', { revision: 1 })),
      makeEntry(makeGoal('f2', { revision: 2 })),
      makeEntry(makeGoal('f3', { revision: 3 })),
    ];

    expect(selectInlineEnhancedGoals(failedEntries)).toEqual([]);
    expect(selectRecentFailedEnhancedGoals(failedEntries).length).toBeGreaterThan(0);

    const entryMap = Object.fromEntries(failedEntries.map((e, i) => [`k-${i}`, e]));
    expect(selectStatusBarEnhancedSummary(entryMap, {}, PROJECT_PATH)).toBeNull();

    const snapshot: EnhancedGenerationRuntimeSnapshot = {
      status: 'available',
      goals: failedEntries.map((e) => e.goal),
    };
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      chapter: {
        resolveEnhancedGenerationGoals: vi.fn(async () => snapshot),
        onEnhancedGenerationUpdated: vi.fn(() => () => {}),
      },
      git: {
        isRepo: vi.fn(async () => false),
      },
    };

    const { container: railContainer } = render(
      <AgentAttentionRail
        resolvedLocale="zh-CN"
        projectPath={PROJECT_PATH}
        sessionId={SESSION_ID}
        enhancedStatus="available"
        enhancedGoals={failedEntries}
        onRetryEnhanced={vi.fn()}
        hasLiveChatEnhancedGoal={false}
        isDialoguePendingError={false}
        showNativeResponseUnavailable={false}
        showTurnStoppedLine={false}
        hasSessionTailError={false}
        error={null}
        generating={false}
        retryScope={{ sessionId: SESSION_ID, projectPath: PROJECT_PATH, disabled: false }}
        retryMessage={null}
        hasTurnCheckpoint={false}
        onRetryMessage={vi.fn()}
        onResumeContinue={vi.fn()}
        onResumeRerun={vi.fn()}
        onClearAgentError={vi.fn()}
        t={zhT}
      />,
      { wrapper },
    );
    expect(
      railContainer.querySelectorAll('[data-testid="enhanced-goal-status-strip"]'),
    ).toHaveLength(0);

    const { container: statusBarContainer } = render(<StatusBar />, { wrapper });
    expect(
      statusBarContainer.querySelector('[data-testid="status-bar-enhanced-indicator"]'),
    ).toBeNull();
    expect(statusBarContainer.textContent ?? '').not.toContain('未完成目标 · 需重来');
  });

  it('hides budget/Token/held ledger on non-budget failure cards and shows neutral title on budget-paused cards', () => {
    const onDismiss = vi.fn();
    const nonBudgetFailed = makeGoal('non-budget', {
      family: 'write',
      reasonCode: 'host-fault',
      canContinue: false,
      budget: {
        caps: { tokens: 60_000 },
        known: { tokens: 1200 },
        held: { tokens: 500 },
        hasUnknown: false,
        hasViolation: false,
      },
    });

    const { rerender } = render(
      <EnhancedGoalStatusStrip
        entry={makeEntry(nonBudgetFailed)}
        locale="zh-CN"
        onDismiss={onDismiss}
      />,
      { wrapper },
    );

    const strip = screen.getByTestId('enhanced-goal-status-strip');
    expect(screen.queryByTestId('enhanced-goal-budget')).toBeNull();
    expect(strip.textContent ?? '').not.toContain('额度保护');
    expect(strip.textContent ?? '').not.toContain('冻结');
    expect(strip.textContent ?? '').not.toContain('60,000');

    const dismissBtn = screen.getByTestId('enhanced-goal-dismiss-btn');
    fireEvent.click(dismissBtn);
    expect(onDismiss).toHaveBeenCalledTimes(1);

    const budgetPaused = makeGoal('budget-hit', {
      family: 'write',
      stage: 'resource-paused',
      canContinue: true,
      reasonCode: 'budget-paused',
      budget: {
        caps: { tokens: 60_000 },
        known: { tokens: 60_000 },
        held: {},
        hasUnknown: false,
        hasViolation: true,
      },
    });

    rerender(<EnhancedGoalStatusStrip entry={makeEntry(budgetPaused)} locale="zh-CN" />);

    const budgetBox = screen.getByTestId('enhanced-goal-budget');
    expect(budgetBox).toHaveTextContent('本次观测用量');
    expect(budgetBox.textContent ?? '').not.toContain('额度保护');
  });

  it('caps AgentAttentionRail primary surface to 1 card and folds overflow behind toggle, with at most 1 enhanced read error banner', () => {
    const pausedA = makeEntry(
      makeGoal('pa', {
        family: 'write',
        stage: 'resource-paused',
        canContinue: true,
        reasonCode: 'yield',
      }),
    );
    const pausedB = makeEntry(
      makeGoal('pb', {
        family: 'revise',
        stage: 'resource-paused',
        canContinue: true,
        reasonCode: 'yield',
      }),
    );

    render(
      <AgentAttentionRail
        resolvedLocale="zh-CN"
        projectPath={PROJECT_PATH}
        sessionId={SESSION_ID}
        enhancedStatus="error"
        enhancedGoals={[pausedA, pausedB]}
        onRetryEnhanced={vi.fn()}
        hasLiveChatEnhancedGoal={false}
        isDialoguePendingError={false}
        showNativeResponseUnavailable={false}
        showTurnStoppedLine={false}
        hasSessionTailError={false}
        error={null}
        generating={false}
        retryScope={{ sessionId: SESSION_ID, projectPath: PROJECT_PATH, disabled: false }}
        retryMessage={null}
        hasTurnCheckpoint={false}
        onRetryMessage={vi.fn()}
        onResumeContinue={vi.fn()}
        onResumeRerun={vi.fn()}
        onClearAgentError={vi.fn()}
        t={zhT}
      />,
      { wrapper },
    );

    // At most 1 enhanced-runtime-error banner rendered as primary slot
    expect(screen.getAllByTestId('enhanced-runtime-error')).toHaveLength(1);
    // Overflow toggle collapses the remaining 2 paused goals
    const toggleBtn = screen.getByTestId('agent-attention-rail-overflow');
    expect(toggleBtn).toHaveTextContent('+2');
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByTestId('enhanced-goal-status-strip')).toHaveLength(2);
  });

  it('hides dismissed paused goals from StatusBar (single-source parity) and counts overflow runtime incidents accurately', () => {
    const pausedGoal = makeGoal('dismiss-me', {
      family: 'write',
      stage: 'resource-paused',
      canContinue: true,
      reasonCode: 'yield',
    });
    const entry = makeEntry(pausedGoal);
    const goalId = getEnhancedGoalIdentity(pausedGoal);

    // Before dismiss: StatusBar shows paused pill
    useEnhancedGenerationRuntimeStore.setState({
      entries: { k1: entry as never },
      snapshots: { [PROJECT_PATH]: { status: 'available', goals: [pausedGoal] } as never },
    });
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      git: { isRepo: vi.fn(async () => false) },
    };
    const { unmount } = render(<StatusBar />, { wrapper });
    expect(screen.getByTestId('status-bar-enhanced-indicator')).toBeInTheDocument();

    // After dismiss via single-source helper: StatusBar hides paused pill immediately
    act(() => {
      dismissEnhancedGoalId(PROJECT_PATH, goalId);
    });
    expect(
      selectStatusBarEnhancedSummary({ k1: entry }, {}, PROJECT_PATH, new Set([goalId])),
    ).toBeNull();
    expect(screen.queryByTestId('status-bar-enhanced-indicator')).toBeNull();
    unmount();
    useEnhancedGenerationRuntimeStore.setState({ entries: {}, snapshots: {} });

    // Overflow runtime-incidents count includes ALL extra incident cards even when runtime-incidents is in overflow
    useAppStore.setState({
      runtimeIncidentCards: [
        {
          incidentId: 'inc-1',
          sessionId: SESSION_ID,
          projectPath: PROJECT_PATH,
          subsystem: 'provider',
          severity: 'error',
          titleKey: 'agent.runtimeIncident.titleProvider',
          summaryKey: 'agent.runtimeIncident.summaryGeneric',
          actions: [],
          createdAt: '2026-12-13T00:00:00.000Z',
        },
        {
          incidentId: 'inc-2',
          sessionId: SESSION_ID,
          projectPath: PROJECT_PATH,
          subsystem: 'provider',
          severity: 'error',
          titleKey: 'agent.runtimeIncident.titleProvider',
          summaryKey: 'agent.runtimeIncident.summaryGeneric',
          actions: [],
          createdAt: '2026-12-13T00:01:00.000Z',
        },
        {
          incidentId: 'inc-3',
          sessionId: SESSION_ID,
          projectPath: PROJECT_PATH,
          subsystem: 'provider',
          severity: 'error',
          titleKey: 'agent.runtimeIncident.titleProvider',
          summaryKey: 'agent.runtimeIncident.summaryGeneric',
          actions: [],
          createdAt: '2026-12-13T00:02:00.000Z',
        },
      ],
    } as never);

    render(
      <AgentAttentionRail
        resolvedLocale="zh-CN"
        projectPath={PROJECT_PATH}
        sessionId={SESSION_ID}
        enhancedStatus="error"
        enhancedGoals={[]}
        onRetryEnhanced={vi.fn()}
        hasLiveChatEnhancedGoal={false}
        isDialoguePendingError={false}
        showNativeResponseUnavailable={false}
        showTurnStoppedLine={false}
        hasSessionTailError={false}
        error={null}
        generating={false}
        retryScope={{ sessionId: SESSION_ID, projectPath: PROJECT_PATH, disabled: false }}
        retryMessage={null}
        hasTurnCheckpoint={false}
        onRetryMessage={vi.fn()}
        onResumeContinue={vi.fn()}
        onResumeRerun={vi.fn()}
        onClearAgentError={vi.fn()}
        t={zhT}
      />,
      { wrapper },
    );

    // Primary slot is enhanced-runtime-error; overflow has 3 runtime incident cards -> +3 (not +1!)
    const overflowBtn = screen.getByTestId('agent-attention-rail-overflow');
    expect(overflowBtn).toHaveTextContent('+3');
    useAppStore.setState({ runtimeIncidentCards: [] } as never);
  });

  it('hides +追加额度 on non-budget host-fault paused cards and suppresses same-session enhanced goals in InterruptedWorkBanner', async () => {
    const pausedBudget = {
      caps: { tokens: 60_000 },
      known: { tokens: 500 },
      held: {},
      hasUnknown: false,
      hasViolation: false,
    };
    const makePaused = (id: string, reasonCode: 'host-fault' | 'yield') =>
      makeGoal(id, {
        family: 'write',
        stage: 'resource-paused',
        canContinue: true,
        reasonCode,
        budget: pausedBudget,
      });
    const hostFaultPaused = makePaused('host-fault-paused', 'host-fault');
    const yieldPaused = makePaused('yield-paused', 'yield');

    const { rerender, unmount } = render(
      <EnhancedGoalStatusStrip
        entry={makeEntry(hostFaultPaused)}
        locale="zh-CN"
        onDismiss={vi.fn()}
      />,
      { wrapper },
    );
    expect(screen.queryByRole('button', { name: /追加额度/ })).toBeNull();
    expect(screen.getByRole('button', { name: '继续' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '取消' })).toBeInTheDocument();
    expect(screen.getByTestId('enhanced-goal-dismiss-btn')).toBeInTheDocument();

    rerender(
      <EnhancedGoalStatusStrip entry={makeEntry(yieldPaused)} locale="zh-CN" onDismiss={vi.fn()} />,
    );
    expect(screen.getByRole('button', { name: /追加额度/ })).toBeInTheDocument();
    unmount();

    // Same-session paused enhanced goal is already rendered in AgentAttentionRail -> suppressed in InterruptedWorkBanner
    const crossSessionPaused = makeGoal('cross-sess', {
      ref: {
        goalKey: 'goal:cross-sess',
        operation: {
          originalRequestId: 'req-cross-sess',
          projectPath: PROJECT_PATH,
          sessionId: 'sess-other',
        },
      },
      family: 'write',
      stage: 'resource-paused',
      canContinue: true,
      reasonCode: 'yield',
    });
    const prevDesktop = (window as unknown as { closureDesktop?: unknown }).closureDesktop;
    const resolveGoals = vi.fn(async () => ({
      status: 'available' as const,
      goals: [hostFaultPaused],
    }));
    const asyncNull = vi.fn(async () => null);
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      chapter: {
        resolveGoals,
        listGoals: vi.fn(async () => ({ status: 'available' as const, goals: [] })),
        readGoal: asyncNull,
        readContentRatings: vi.fn(async () => ({ status: 'unavailable' as const, items: [] })),
        continueGoal: asyncNull,
        cancelGoal: asyncNull,
      },
    };
    useEnhancedGenerationRuntimeStore.setState({ entries: {}, snapshots: {} });
    useAppStore.setState({
      interruptedWorkItems: [],
      interruptedBannerDismissed: false,
      interruptedBannerDismissedByProject: {},
    } as never);

    try {
      const { rerender: rerenderBanner, unmount: unmountBanner } = render(
        <InterruptedWorkBanner activeAttentionSessionId={SESSION_ID} />,
        { wrapper },
      );
      await waitFor(() =>
        expect(resolveGoals).toHaveBeenCalledWith({ projectPath: PROJECT_PATH, sessionId: '*' }),
      );
      expect(screen.queryByTestId('interrupted-work-banner')).toBeNull();

      // Without activeAttentionSessionId, the same loaded goal surfaces normally (proves real suppression)
      rerenderBanner(<InterruptedWorkBanner activeAttentionSessionId={null} />);
      expect(await screen.findByTestId('interrupted-work-banner')).toBeInTheDocument();
      unmountBanner();

      // Cross-session paused goal MUST surface in InterruptedWorkBanner while same-session remains filtered
      resolveGoals.mockResolvedValue({
        status: 'available' as const,
        goals: [hostFaultPaused, crossSessionPaused],
      });
      useEnhancedGenerationRuntimeStore.setState({ entries: {}, snapshots: {} });
      const { unmount: unmountCross } = render(
        <InterruptedWorkBanner activeAttentionSessionId={SESSION_ID} />,
        { wrapper },
      );
      const banner = await screen.findByTestId('interrupted-work-banner');
      fireEvent.click(within(banner).getByRole('button', { name: /查看明细|展开/ }));
      expect(screen.getAllByTestId('interrupted-enhanced-goal-item')).toHaveLength(1);
      unmountCross();
    } finally {
      (window as unknown as { closureDesktop?: unknown }).closureDesktop = prevDesktop;
      useEnhancedGenerationRuntimeStore.setState({ entries: {}, snapshots: {} });
    }
  });

  it('deduplicates same-session dialogue/provider incident cards matching session-tail-error and clears them on dismiss', () => {
    const rawPrimaryError =
      'model request admission denied: run-budget-native-operation-tool-effect-unknown';
    const equivalentRawSummary = 'native-operation-tool-effect-unknown';
    const makeIncident = (
      incidentId: string,
      subsystem: string,
      summary: string,
      sessionId = SESSION_ID,
    ) => ({
      incidentId,
      sessionId,
      projectPath: PROJECT_PATH,
      subsystem,
      tier: 'D',
      severity: 'error',
      category: 'provider',
      title: 'Runtime incident',
      summary,
      occurrences: 1,
      autoResumeState: 'none',
      actions: ['dismiss'],
      createdAtMs: 1_760_000_000_000,
    });

    try {
      // Case 1: Only matching dialogue + provider duplicates alongside session-tail-error -> 1 card, no overflow toggle
      useAppStore.setState({
        agentError: rawPrimaryError,
        agentSessionStatus: 'error',
        runtimeIncidentCards: [
          makeIncident('dup-dialogue', 'dialogue', rawPrimaryError),
          makeIncident('dup-provider', 'provider', equivalentRawSummary),
        ],
      } as never);

      const { unmount } = render(
        <AgentAttentionRail
          resolvedLocale="zh-CN"
          projectPath={PROJECT_PATH}
          sessionId={SESSION_ID}
          enhancedStatus="available"
          enhancedGoals={[]}
          onRetryEnhanced={vi.fn()}
          hasLiveChatEnhancedGoal={false}
          isDialoguePendingError={false}
          showNativeResponseUnavailable={false}
          showTurnStoppedLine={false}
          hasSessionTailError={true}
          error={rawPrimaryError}
          generating={false}
          retryScope={{ sessionId: SESSION_ID, projectPath: PROJECT_PATH, disabled: false }}
          retryMessage={null}
          hasTurnCheckpoint={false}
          onRetryMessage={vi.fn()}
          onResumeContinue={vi.fn()}
          onResumeRerun={vi.fn()}
          onClearAgentError={() => useAppStore.getState().clearAgentError()}
          t={zhT}
        />,
        { wrapper },
      );

      expect(screen.getByText(zhT('agent.errorWriteEffectUnknown'))).toBeInTheDocument();
      expect(screen.queryByTestId('agent-attention-rail-overflow')).toBeNull();
      expect(screen.queryAllByTestId('runtime-incident-card')).toHaveLength(0);
      unmount();

      // Case 2: Duplicates mixed with distinct embedding/research incidents & other-session duplicate
      useAppStore.setState({
        agentError: rawPrimaryError,
        agentSessionStatus: 'error',
        runtimeIncidentCards: [
          makeIncident('dup-dialogue', 'dialogue', rawPrimaryError),
          makeIncident('dup-provider', 'provider', equivalentRawSummary),
          makeIncident('inc-embedding', 'embedding', '向量索引暂时不可用'),
          makeIncident('inc-research', 'research', '检索服务超时'),
          makeIncident('other-sess-dialogue', 'dialogue', rawPrimaryError, 'sess-other'),
        ],
      } as never);

      const { rerender } = render(
        <AgentAttentionRail
          resolvedLocale="zh-CN"
          projectPath={PROJECT_PATH}
          sessionId={SESSION_ID}
          enhancedStatus="available"
          enhancedGoals={[]}
          onRetryEnhanced={vi.fn()}
          hasLiveChatEnhancedGoal={false}
          isDialoguePendingError={false}
          showNativeResponseUnavailable={false}
          showTurnStoppedLine={false}
          hasSessionTailError={true}
          error={rawPrimaryError}
          generating={false}
          retryScope={{ sessionId: SESSION_ID, projectPath: PROJECT_PATH, disabled: false }}
          retryMessage={null}
          hasTurnCheckpoint={false}
          onRetryMessage={vi.fn()}
          onResumeContinue={vi.fn()}
          onResumeRerun={vi.fn()}
          onClearAgentError={() => useAppStore.getState().clearAgentError()}
          t={zhT}
        />,
        { wrapper },
      );

      // Overflow count excludes both duplicate cards (+2 for embedding & research, not +4)
      const overflowBtn = screen.getByTestId('agent-attention-rail-overflow');
      expect(overflowBtn).toHaveTextContent('+2');
      fireEvent.click(overflowBtn);
      const expandedCards = screen.getAllByTestId('runtime-incident-card');
      expect(expandedCards).toHaveLength(2);
      expect(expandedCards.map((el) => el.getAttribute('data-incident-id'))).toEqual([
        'inc-embedding',
        'inc-research',
      ]);

      // Case 3: Dismissing primary banner clears matching same-session dialogue/provider cards without touching others
      const dismissBtn = screen.getByRole('button', {
        name: zhT('agent.turnResume.dismissNotice'),
      });
      fireEvent.click(dismissBtn);

      const remaining = useAppStore.getState().runtimeIncidentCards;
      expect(useAppStore.getState().agentError).toBeNull();
      expect(remaining.map((c) => c.incidentId)).toEqual([
        'inc-embedding',
        'inc-research',
        'other-sess-dialogue',
      ]);

      rerender(
        <AgentAttentionRail
          resolvedLocale="zh-CN"
          projectPath={PROJECT_PATH}
          sessionId={SESSION_ID}
          enhancedStatus="available"
          enhancedGoals={[]}
          onRetryEnhanced={vi.fn()}
          hasLiveChatEnhancedGoal={false}
          isDialoguePendingError={false}
          showNativeResponseUnavailable={false}
          showTurnStoppedLine={false}
          hasSessionTailError={false}
          error={null}
          generating={false}
          retryScope={{ sessionId: SESSION_ID, projectPath: PROJECT_PATH, disabled: false }}
          retryMessage={null}
          hasTurnCheckpoint={false}
          onRetryMessage={vi.fn()}
          onResumeContinue={vi.fn()}
          onResumeRerun={vi.fn()}
          onClearAgentError={() => useAppStore.getState().clearAgentError()}
          t={zhT}
        />,
      );

      expect(screen.queryByText(zhT('agent.errorWriteEffectUnknown'))).toBeNull();
      expect(
        screen
          .getAllByTestId('runtime-incident-card')
          .map((el) => el.getAttribute('data-incident-id')),
      ).toEqual(['inc-embedding', 'inc-research']);
    } finally {
      useAppStore.setState({
        agentError: null,
        agentSessionStatus: 'idle',
        runtimeIncidentCards: [],
      } as never);
    }
  });
});
